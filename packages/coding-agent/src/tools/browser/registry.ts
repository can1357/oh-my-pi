import * as path from "node:path";
import { errorMessage, isCompiledBinary, logger, postmortem, untilAborted, workerHostEntry } from "@oh-my-pi/pi-utils";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Subprocess } from "bun";
import type { Browser, ConnectOptions } from "puppeteer-core";
import { ToolAbortError, ToolError } from "../tool-errors";
import { shortenPath } from "../../utils/render-utils";
import {
	buildSpawnArgs,
	findFreeCdpPort,
	findReusableCdp,
	gracefulKillTreeOnce,
	isCdpWebSocketUrl,
	normalizeAppArgs,
	normalizeConnectedCdpUrl,
	ownedChromiumProfile,
	waitForCdp,
} from "./attach";
import { displayCdpUrl, endpointRedactor } from "./cdp-url";
import {
	type CloudBrowserProviderId,
	type CloudBrowserSession,
	type CloudCredential,
	openCloudBrowserSession,
	resolveCloudCredential,
} from "./cloud";
import { type CmuxKind, CmuxUnavailableError } from "./cmux/rpc";
import { CmuxSocketClient } from "./cmux/socket-client";
import {
	BROWSER_PROTOCOL_TIMEOUT_MS,
	CdpHandshakeError,
	closeLaunchedBrowser,
	connectPuppeteer,
	DEFAULT_VIEWPORT,
	launchHeadlessBrowser,
	loadPuppeteer,
	removeUserDataDir,
	seedOwnedProfilePreferences,
	type StealthState,
} from "./launch";
import { reapOrphanSharedTargets, type SharedTargetScope } from "./orphan-registry";
import type { RelayKind } from "./relay/kind";
import { canRunRelayNativeHostLauncher, relayNativeHostLauncher } from "./relay/native-host-manifest";
import {
	type RelayWaitOutcome,
	requestRelayRestart,
	UPDATE_RELAY_EXTENSION,
	waitForRelayExtension,
} from "./relay/probe";
import { ensureSharedBrowser } from "./shared-daemon";
import type { TernKind } from "./tern/kind";
import { TernSocketClient } from "./tern/wire";
import type { UnitLease } from "./unit-lease";
import { WebKitHost } from "./webkit/host";
import type { WebKitKind } from "./webkit/kind";

export type PuppeteerBrowserKind =
	| {
			kind: "headless";
			headless: boolean;
			/** Process-local launch flag; shared browsers use the tab-scoped CDP override instead. */
			insecure?: boolean;
	  }
	| { kind: "spawned"; path: string; args?: string[] }
	| { kind: "connected"; cdpUrl: string }
	/** A session omp creates at a cloud browser vendor (`browser.provider`) and releases when the handle is disposed. */
	| { kind: "cloud"; provider: CloudBrowserProviderId; profile?: string }
	| RelayKind;

export type BrowserKind = PuppeteerBrowserKind | CmuxKind | TernKind | WebKitKind;

export type BrowserKindTag = BrowserKind["kind"];

interface BrowserHandleCommon {
	key: string;
	kind: BrowserKind;
	refCount: number;
}

export interface PuppeteerBrowserHandle extends BrowserHandleCommon {
	kind: PuppeteerBrowserKind;
	browser: Browser;
	/** Browser-level WebSocket endpoint tab workers attach through. */
	wsEndpoint: string;
	cdpUrl?: string;
	/** The browser's main process, which owns its windows on screen; unknown for connected endpoints and the relay. */
	pid?: number;
	/** OMP-owned temp Chromium profile directory removed on dispose (process-local headless launches). */
	userDataDir?: string;
	/** Daemon unit backing this handle; dispose disconnects instead of closing, kill routes to the daemon. */
	sharedDaemon?: { name: string; projectDir: string };
	/** Lease on the shared Chromium daemon unit this handle uses; released on dispose. */
	daemonLease?: UnitLease;
	subprocess?: Subprocess;
	/** The cloud vendor session behind a `cloud` handle; dispose releases it, so its billing stops. */
	cloud?: CloudBrowserSession;
	/** The redial in flight after omp's connection to the `cloud` session dropped; concurrent opens share it. */
	reconnecting?: Promise<void>;
	stealth: StealthState;
}

export interface CmuxBrowserHandle extends BrowserHandleCommon {
	kind: CmuxKind;
	client: CmuxSocketClient;
	surface?: string;
}

/** A connection to the Tern daemon whose browser PiPs host this handle's tabs. */
export interface TernBrowserHandle extends BrowserHandleCommon {
	kind: TernKind;
	tern: TernSocketClient;
}

/** omp's own WebKit host process (started and stopped with the handle), whose web views are this handle's tabs. */
export interface WebKitBrowserHandle extends BrowserHandleCommon {
	kind: WebKitKind;
	webkit: WebKitHost;
}

export type BrowserHandle = PuppeteerBrowserHandle | CmuxBrowserHandle | TernBrowserHandle | WebKitBrowserHandle;

/**
 * Durable-ownership scope for a browser handle, or undefined unless it is the project-shared daemon-supervised
 * Chromium (the only browser whose targets outlive their creating process and need cross-process orphan reaping).
 */
export function sharedTargetScopeOf(handle: BrowserHandle): SharedTargetScope | undefined {
	if (!("browser" in handle) || handle.kind.kind !== "headless" || !handle.sharedDaemon) return undefined;
	return { projectDir: handle.sharedDaemon.projectDir, daemonName: handle.sharedDaemon.name };
}

/** Controls bounded browser-handle teardown and identifies the owning resource in timeout diagnostics. */
export interface ReleaseBrowserOptions {
	kill: boolean;
	timeoutMs?: number;
	resource?: string;
	/** Session releasing the hold; a spawned app parked by its last release belongs to it (issue #15953). */
	ownerId?: string;
}

const browsers = new Map<string, BrowserHandle>();

/** Whether `subprocess` has ended; a signal-killed process (POSIX SIGTERM/SIGKILL) keeps a null `exitCode`. */
function hasExited(subprocess: Subprocess): boolean {
	return subprocess.exitCode !== null || (subprocess.signalCode ?? null) !== null;
}

/** An application omp spawned whose last tab closed without `kill`: still omp's to reattach to and to terminate. */
interface ParkedSpawnedApp {
	subprocess: Subprocess;
	cdpUrl: string;
	ownerId?: string;
}

/**
 * Spawned apps kept running after their last tab, by browser key. A later open of the same app adopts the entry (and
 * the duty to kill it) instead of borrowing it through CDP discovery; the owning session's dispose, `close({ all, kill
 * })`, or process exit terminates it. Without this the process outlived every session that could reap it.
 */
const parkedSpawnedApps = new Map<string, ParkedSpawnedApp>();
let cancelParkedAppsExitCleanup: (() => void) | undefined;

function parkSpawnedApp(key: string, app: ParkedSpawnedApp): void {
	const previous = parkedSpawnedApps.get(key);
	parkedSpawnedApps.set(key, app);
	// A replaced entry is a second launch of the same app: nothing could adopt it anymore.
	if (previous && previous.subprocess !== app.subprocess) void killSpawnedApp(previous);
	cancelParkedAppsExitCleanup ??= postmortem.register(
		"browser-spawned-apps",
		async () => {
			await killParkedSpawnedApps();
		},
		{
			exitOnly: true,
		},
	);
}

async function killSpawnedApp(app: ParkedSpawnedApp): Promise<void> {
	if (hasExited(app.subprocess)) return;
	await gracefulKillTreeOnce(app.subprocess.pid).catch(err => {
		logger.debug("Failed to kill spawned browser app", { pid: app.subprocess.pid, error: errorMessage(err) });
	});
}

/**
 * Terminate spawned apps parked after their last tab closed: those `ownerId` released, or all of them when omitted.
 * Returns how many were still running.
 */
export async function killParkedSpawnedApps(ownerId?: string): Promise<number> {
	const doomed: ParkedSpawnedApp[] = [];
	for (const [key, app] of parkedSpawnedApps) {
		if (ownerId !== undefined && app.ownerId !== ownerId) continue;
		parkedSpawnedApps.delete(key);
		if (!hasExited(app.subprocess)) doomed.push(app);
	}
	if (parkedSpawnedApps.size === 0) {
		cancelParkedAppsExitCleanup?.();
		cancelParkedAppsExitCleanup = undefined;
	}
	await Promise.all(doomed.map(killSpawnedApp));
	return doomed.length;
}

/** Adopt the parked app for `key` when it still answers CDP; a dead or unreachable one is killed and dropped. */
async function adoptParkedSpawnedApp(
	kind: Extract<PuppeteerBrowserKind, { kind: "spawned" }>,
	key: string,
): Promise<PuppeteerBrowserHandle | undefined> {
	const parked = parkedSpawnedApps.get(key);
	if (!parked) return undefined;
	parkedSpawnedApps.delete(key);
	if (hasExited(parked.subprocess)) return undefined;
	try {
		const browser = await connectCdp({ browserURL: parked.cdpUrl });
		return puppeteerHandle(kind, browser, {
			cdpUrl: parked.cdpUrl,
			pid: parked.subprocess.pid,
			subprocess: parked.subprocess,
		});
	} catch (err) {
		logger.debug("Parked spawned app no longer answers CDP; relaunching", {
			cdpUrl: parked.cdpUrl,
			error: errorMessage(err),
		});
		await killSpawnedApp(parked);
		return undefined;
	}
}

/**
 * In-flight opens by browser key, so concurrent acquisitions share one launch instead of storming Chromium.
 * `settled` resolves once the open settles or its caller aborts, whichever comes first.
 */
const pendingOpens = new Map<string, { settled: Promise<void> }>();

export function browserKey(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `headless:${kind.headless ? "1" : "0"}:${kind.insecure ? "tls" : ""}`;
		case "spawned":
			return `spawned:${JSON.stringify([kind.path, kind.args ?? []])}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "cloud":
			return `cloud:${kind.provider}:${kind.profile ?? ""}`;
		case "relay":
			return kind.windowsInstance === undefined
				? `relay:${kind.cdpUrl}`
				: `relay-windows:${kind.cdpUrl}:${kind.windowsInstance}`;
		case "cmux":
			return `cmux:${kind.socketPath}`;
		case "tern":
			return `tern:${kind.socketPath}:${kind.pane}`;
		case "webkit":
			return `webkit:${kind.path}`;
	}
}

export interface AcquireBrowserOptions {
	cwd: string;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	signal?: AbortSignal;
	/** Ask a relay served by an older omp to restart from the installed one. Default true. */
	restartRelay?: boolean;
	/** Credential store for a cloud vendor's API key; without one, only its environment variable counts. */
	authStorage?: AuthStorage;
	/** The omp session opening the browser: with several stored keys for a cloud vendor, it keeps using one of them. */
	sessionId?: string;
	/**
	 * The cloud browser of a tab this open may reuse. It is returned while its session is reachable, whichever account
	 * the caller's own key belongs to: a subagent reusing its parent's tab may resolve another of several stored keys.
	 */
	reuse?: BrowserHandle;
}

function isConnected(handle: BrowserHandle): boolean {
	if ("client" in handle) return true;
	if ("tern" in handle) return handle.tern.connected;
	if ("webkit" in handle) return handle.webkit.client.connected;
	return handle.browser.connected;
}

/** Whether `handle` still serves its vendor session, redialing one whose connection dropped. */
async function cloudHandleReachable(handle: BrowserHandle, signal?: AbortSignal): Promise<boolean> {
	while (browsers.get(handle.key) === handle) {
		if (isConnected(handle)) return true;
		if (!("browser" in handle) || !handle.cloud) return false;
		// Tabs drive the session over their own connections, so losing omp's does not mean it ended.
		handle.reconnecting ??= reconnectCloudHandle(handle, handle.cloud).finally(() => {
			handle.reconnecting = undefined;
		});
		const { reconnecting } = handle;
		await untilAborted(signal, () => reconnecting);
	}
	return false;
}

export async function acquireBrowser(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	if (kind.kind === "spawned") kind = { ...kind, args: normalizeAppArgs(kind.path, kind.args, opts.cwd) };
	if (opts.reuse && (await cloudHandleReachable(opts.reuse, opts.signal))) return opts.reuse;
	// A cloud session belongs to the account whose key created it: the handle cache and the single flight are keyed by
	// that account, so a caller with another key (or none: resolving throws) receives it only to reuse a tab (`reuse`).
	const cloud =
		kind.kind === "cloud"
			? await resolveCloudCredential(kind.provider, {
					authStorage: opts.authStorage,
					sessionId: opts.sessionId,
					signal: opts.signal,
				})
			: undefined;
	const key = cloud ? `${browserKey(kind)}:${cloud.scope}` : browserKey(kind);
	for (;;) {
		const existing = browsers.get(key);
		if (existing) {
			if ("browser" in existing && existing.cloud) {
				if (await cloudHandleReachable(existing, opts.signal)) return existing;
				continue;
			}
			if (isConnected(existing)) return existing;
			browsers.delete(key);
			await disposeBrowserHandle(existing, { kill: false });
			continue;
		}
		// The tool wrapper's `untilAborted` only rejects its outer promise on abort; without this check the open would
		// still fire and its result would land in `browsers` below.
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");

		// Single-flight per key: N simultaneous opens would each launch a Chromium and leak all but the last.
		const pending = pendingOpens.get(key);
		if (pending) {
			await untilAborted(opts.signal, () => pending.settled);
			continue;
		}
		const open = openBrowserHandle(kind, opts, cloud && { credential: cloud, key });
		const settled = Promise.withResolvers<void>();
		const entry = { settled: settled.promise };
		// An open whose caller aborted stops being this key's single flight at once, so waiters start a fresh attempt
		// instead of waiting out a launch that may never return; only the registered entry is removed. A spawned app
		// keeps its key until its abandoned open is disposed: that kills the app a fresh attempt could otherwise adopt.
		const clearEntry = () => {
			opts.signal?.removeEventListener("abort", clearEntry);
			if (pendingOpens.get(key) === entry) pendingOpens.delete(key);
			settled.resolve();
		};
		if (kind.kind !== "spawned") opts.signal?.addEventListener("abort", clearEntry, { once: true });
		pendingOpens.set(key, entry);
		let handle: BrowserHandle;
		try {
			handle = await open;
		} catch (error) {
			clearEntry();
			throw error;
		}
		// The launch may resolve after the caller aborted; published, the handle would sit at refCount 0 forever and its
		// process survive to exit (issue #3963).
		if (opts.signal?.aborted) {
			await disposeBrowserHandle(handle, { kill: kind.kind === "spawned" }).catch(err => {
				logger.debug("Failed to dispose orphan browser after abort", { error: errorMessage(err) });
			});
			clearEntry();
			throw new ToolAbortError("Browser open aborted");
		}
		browsers.set(key, handle);
		clearEntry();
		return handle;
	}
}

/**
 * Attach to a browser websocket directly: it may serve no HTTP discovery (`/json/version`) to poll or resolve it through,
 * as with Chrome's and Edge's built-in remote debugging, whose handshake waits until the user allows the connection.
 * An abort stops waiting and drops a connection that completes later. A refused or failed handshake names the
 * endpoint ({@link displayCdpUrl}).
 */
async function connectCdpWebSocket(cdpUrl: string, signal?: AbortSignal): Promise<Browser> {
	const connecting = connectCdp({ browserWSEndpoint: cdpUrl });
	try {
		return signal ? await untilAborted(signal, () => connecting) : await connecting;
	} catch (err) {
		if (signal?.aborted) {
			void connecting.then(
				browser => browser.disconnect(),
				() => {},
			);
			throw new ToolAbortError("Browser open aborted");
		}
		const shown = displayCdpUrl(cdpUrl);
		const reason = endpointRedactor([cdpUrl])(errorMessage(err));
		throw new ToolError(`Cannot attach to the CDP browser websocket ${shown}: ${reason}`);
	}
}

/** Attach to a CDP endpoint: a browser websocket directly, an HTTP discovery endpoint once it answers. */
async function connectCdpEndpoint(cdpUrl: string, signal?: AbortSignal): Promise<Browser> {
	if (isCdpWebSocketUrl(cdpUrl)) return await connectCdpWebSocket(cdpUrl, signal);
	await waitForCdp(cdpUrl, 5_000, signal);
	return await connectCdp({ browserURL: cdpUrl });
}

/**
 * Create a session at the cloud vendor and attach to it as a connected endpoint. A failed or aborted attach releases
 * the session (billing stops); errors name the vendor session, never its CDP URL, which carries the session's token.
 * The handle carries `key`, which names the account (`credential`) the session belongs to.
 */
async function openCloudHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "cloud" }>,
	opts: AcquireBrowserOptions,
	scoped: { credential: CloudCredential; key: string } | undefined,
): Promise<PuppeteerBrowserHandle> {
	const cloud = await openCloudBrowserSession(kind.provider, kind.profile, {
		authStorage: opts.authStorage,
		signal: opts.signal,
		credential: scoped?.credential,
	});
	try {
		return puppeteerHandle(kind, await connectCdpEndpoint(cloud.cdpUrl, opts.signal), {
			key: scoped?.key ?? browserKey(kind),
			cdpUrl: cloud.cdpUrl,
			cloud,
		});
	} catch (err) {
		await cloud.release();
		if (err instanceof ToolAbortError) throw err;
		const redact = endpointRedactor([cloud.cdpUrl, err instanceof CdpHandshakeError ? err.endpoint : undefined], {
			cloud,
		});
		throw new ToolError(`Cannot attach to the ${cloud.label} cloud browser: ${redact(errorMessage(err))}`);
	}
}

/** How long a dropped cloud session is redialed; the rest of an open's timeout (30 s by default) can still create one. */
const CLOUD_RECONNECT_TIMEOUT_MS = 10_000;

/**
 * Reattach `handle` to its still-running vendor session. One that cannot be reached leaves the registry, so the next
 * open creates another; tabs still holding it keep it until the last one closes, which releases it. The attempt has a
 * deadline of its own and no caller's signal, since concurrent opens share it. Never throws.
 */
async function reconnectCloudHandle(handle: PuppeteerBrowserHandle, cloud: CloudBrowserSession): Promise<void> {
	const deadline = AbortSignal.timeout(CLOUD_RECONNECT_TIMEOUT_MS);
	const connecting = connectCdpEndpoint(cloud.cdpUrl, deadline);
	try {
		const browser = await untilAborted(deadline, () => connecting);
		// The last tab closed meanwhile, which released the session.
		if (browsers.get(handle.key) !== handle) {
			void browser.disconnect();
			return;
		}
		handle.browser = browser;
		handle.wsEndpoint = browser.wsEndpoint();
		// The old stealth session died with its connection.
		handle.stealth = { browserSession: null, override: null };
	} catch (err) {
		// A connection that completes past the deadline is dropped.
		void connecting.then(
			browser => browser.disconnect(),
			() => {},
		);
		const redact = endpointRedactor([cloud.cdpUrl, err instanceof CdpHandshakeError ? err.endpoint : undefined], {
			cloud,
		});
		logger.debug(`Cannot reconnect to the ${cloud.label} cloud browser`, {
			session: cloud.id,
			error: redact(errorMessage(err)),
		});
		if (browsers.get(handle.key) !== handle) return;
		browsers.delete(handle.key);
		if (handle.refCount === 0) await disposeBrowserHandle(handle, { kill: false });
	}
}

/** Connect puppeteer to a CDP endpoint with omp's protocol timeout and no viewport override. */
async function connectCdp(endpoint: Pick<ConnectOptions, "browserURL" | "browserWSEndpoint">): Promise<Browser> {
	return await connectPuppeteer(await loadPuppeteer(), {
		...endpoint,
		defaultViewport: null,
		protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
	});
}

function puppeteerHandle(
	kind: PuppeteerBrowserKind,
	browser: Browser,
	fields: Partial<PuppeteerBrowserHandle> = {},
): PuppeteerBrowserHandle {
	return {
		key: browserKey(kind),
		kind,
		browser,
		refCount: 0,
		stealth: { browserSession: null, override: null },
		...fields,
		wsEndpoint: fields.wsEndpoint ?? browser.wsEndpoint(),
	};
}

/** Why a relay that is not ready cannot be used. */
const RELAY_FAILURES: Partial<Record<RelayWaitOutcome, (cdpUrl: string) => string>> = {
	unreachable: cdpUrl =>
		`Nothing serves the omp browser relay at ${cdpUrl}: Chrome is not running with the omp extension. Open Chrome; if the extension is loaded, run \`omp browser-relay install\` to register its native host.`,
	"no-extension": cdpUrl =>
		`The omp browser relay at ${cdpUrl} is up, but its browser never said hello. Reload the omp extension in Chrome.`,
	"outdated-relay": cdpUrl =>
		`The browser relay at ${cdpUrl} comes from an older omp. Run \`omp browser-relay install\` with this omp, then reload the omp extension in Chrome.`,
	"outdated-extension": () => `The omp extension is out of date. ${UPDATE_RELAY_EXTENSION}`,
};

async function openRelayHandle(kind: RelayKind, opts: AcquireBrowserOptions): Promise<PuppeteerBrowserHandle> {
	if (!kind.cdpUrl) {
		// Discovery found no live relay, which omp cannot tell apart from Chrome being closed, the extension missing or
		// its native host failing; every repair stays listed. A launcher that cannot run is the one cause omp can see.
		const launcher = relayNativeHostLauncher();
		const noLauncher = (await canRunRelayNativeHostLauncher(launcher))
			? ""
			: `, and no runnable native host launcher at ${shortenPath(launcher)}`;
		throw new ToolError(
			`No omp browser relay found: omp has no relay endpoint to use${noLauncher}. Chrome may be closed, the omp extension not loaded, or its native host unregistered or failing to start. Open Chrome if it is closed. If it is open with the omp extension, run \`omp browser-relay install --no-chrome\` to register its native host without restarting Chrome, then reload the extension. Without the extension, \`omp browser-relay install\` sets the relay up and tries to load it into Chrome, which can restart Chrome. Or configure browser.relayUrl.`,
		);
	}
	const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
	if (isCdpWebSocketUrl(cdpUrl)) {
		throw new ToolError(
			"The omp browser relay URL must be its HTTP endpoint (for example http://127.0.0.1:9222), not a ws:// browser websocket URL.",
		);
	}
	// The omp extension's native host serves the relay while Chrome runs; nothing here starts it.
	const { windowsInstance } = kind;
	let outcome = await waitForRelayExtension(cdpUrl, opts.signal, { windowsInstance });
	if (windowsInstance !== undefined && outcome !== "ready") {
		const reason =
			outcome === "unreachable"
				? "the verified Windows relay did not answer from WSL"
				: outcome === "no-extension"
					? "the Windows relay has not heard from Chrome"
					: "the Windows relay or Chrome extension is incompatible";
		throw new ToolError(`Cannot connect to the Windows omp browser relay at ${cdpUrl}: ${reason}.`);
	}
	// A host from an older omp keeps serving across upgrades. Restart an incompatible one from the installed omp,
	// and a compatible older one only while no CDP client uses it; an older one that stays is still usable.
	if ((outcome === "outdated-relay" || outcome === "idle-older-relay") && opts.restartRelay !== false) {
		const idleOnly = outcome === "idle-older-relay";
		if (await requestRelayRestart(cdpUrl, { idleOnly, signal: opts.signal }))
			outcome = await waitForRelayExtension(cdpUrl, opts.signal, { restarted: true });
	}
	const failure = RELAY_FAILURES[outcome];
	if (failure) throw new ToolError(failure(cdpUrl));
	const browser = await connectCdp(
		windowsInstance === undefined
			? { browserURL: cdpUrl }
			: { browserWSEndpoint: `ws://${new URL(cdpUrl).host}/cdp` },
	);
	return puppeteerHandle(kind, browser, { cdpUrl });
}

async function openSpawnedHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "spawned" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const exe = kind.path;
	if (!path.isAbsolute(exe)) {
		throw new ToolError(
			`app must be an absolute executable path (got ${JSON.stringify(exe)}). Pass the binary inside Foo.app/Contents/MacOS/, not the .app bundle.`,
		);
	}
	const adopted = await adoptParkedSpawnedApp(kind, browserKey(kind));
	if (adopted) return adopted;
	const appArgs = kind.args ?? [];
	const reused = await findReusableCdp(exe, { signal: opts.signal, appArgs });
	let cdpUrl: string;
	let pid: number;
	let subprocess: Subprocess | undefined;
	if (reused) {
		logger.debug("Reusing existing CDP endpoint for attach", { exe, pid: reused.pid, cdpUrl: reused.cdpUrl });
		({ cdpUrl, pid } = reused);
	} else {
		const port = await findFreeCdpPort();
		const launchArgs = [...buildSpawnArgs(exe, appArgs), `--remote-debugging-port=${port}`];
		const owned = ownedChromiumProfile(exe, appArgs);
		if (owned !== null) await seedOwnedProfilePreferences(owned);
		const child = Bun.spawn([exe, ...launchArgs], {
			cwd: opts.cwd,
			stdout: "ignore",
			stderr: "ignore",
			stdin: "ignore",
		});
		child.unref();
		subprocess = child;
		pid = child.pid;
		cdpUrl = `http://127.0.0.1:${port}`;
		try {
			await waitForCdp(cdpUrl, 30_000, opts.signal);
		} catch (err) {
			await gracefulKillTreeOnce(child.pid).catch(() => undefined);
			if (err instanceof ToolAbortError || (err instanceof Error && err.name === "AbortError")) throw err;
			throw new ToolError(`Failed to attach to ${path.basename(exe)} on ${cdpUrl}: ${(err as Error).message}`);
		}
	}
	let browser: Browser;
	try {
		browser = await connectCdp({ browserURL: cdpUrl });
	} catch (err) {
		if (subprocess) await gracefulKillTreeOnce(subprocess.pid);
		throw new ToolError(`Connected to ${cdpUrl} but puppeteer.connect failed: ${(err as Error).message}`);
	}
	return puppeteerHandle(kind, browser, { cdpUrl, pid, subprocess });
}

async function openBrowserHandle(
	kind: BrowserKind,
	opts: AcquireBrowserOptions,
	cloud?: { credential: CloudCredential; key: string },
): Promise<BrowserHandle> {
	const key = browserKey(kind);
	switch (kind.kind) {
		case "cmux": {
			const client = new CmuxSocketClient({ socketPath: kind.socketPath, password: kind.password });
			await client.connect().catch((error: unknown) => {
				if (error instanceof ToolError && !(error instanceof ToolAbortError)) {
					throw new CmuxUnavailableError(error.message);
				}
				throw error;
			});
			return { key, kind, client, surface: kind.surface, refCount: 0 };
		}
		case "tern": {
			const tern = new TernSocketClient({ socketPath: kind.socketPath });
			await tern.connect();
			return { key, kind, tern, refCount: 0 };
		}
		case "webkit":
			return { key, kind, webkit: await WebKitHost.launch(kind.path, kind.viewer, opts.signal), refCount: 0 };
		case "headless": {
			// Every real omp process (anything with a CLI worker host) MUST use the project-shared daemon-supervised
			// Chromium: per-process launches produced launch storms and orphaned process trees. The process-local launch
			// survives only for hosts that cannot spawn the omp daemon (bun test, SDK embedding without a CLI entry).
			if (isCompiledBinary() || workerHostEntry() !== null) return await openSharedHeadlessHandle(kind, opts);
			const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({
				headless: kind.headless,
				viewport: opts.viewport,
				insecure: kind.insecure,
			});
			return puppeteerHandle(kind, browser, { wsEndpoint, pid: browser.process()?.pid, userDataDir });
		}
		case "connected": {
			const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
			try {
				return puppeteerHandle(kind, await connectCdpEndpoint(cdpUrl, opts.signal), { cdpUrl });
			} catch (err) {
				// Everything omp throws itself already shows the endpoint without its credentials; puppeteer's errors quote it,
				// and the websocket URL an HTTP endpoint advertises, in full.
				if (err instanceof ToolError || err instanceof ToolAbortError) throw err;
				const redact = endpointRedactor([cdpUrl, err instanceof CdpHandshakeError ? err.endpoint : undefined]);
				throw new ToolError(
					`Cannot attach to the CDP endpoint ${displayCdpUrl(cdpUrl)}: ${redact(errorMessage(err))}`,
				);
			}
		}
		case "cloud":
			return await openCloudHandle(kind, opts, cloud);
		case "relay":
			return await openRelayHandle(kind, opts);
		case "spawned":
			return await openSpawnedHandle(kind, opts);
	}
}

export function holdBrowser(handle: BrowserHandle): void {
	handle.refCount++;
}

export async function releaseBrowser(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	handle.refCount = Math.max(0, handle.refCount - 1);
	if (handle.refCount > 0) return;
	// Only evict if the registry still points at THIS handle: `acquireBrowser` may have replaced a disconnected one.
	if (browsers.get(handle.key) === handle) browsers.delete(handle.key);
	await disposeBrowserHandle(handle, opts);
}

function disconnect(handle: PuppeteerBrowserHandle, which: string): void {
	if (!handle.browser.connected) return;
	try {
		handle.browser.disconnect();
	} catch (err) {
		logger.debug(`Failed to disconnect from ${which} browser`, { error: (err as Error).message });
	}
}

async function disposeBrowserHandle(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	if ("client" in handle) return handle.client.close();
	if ("tern" in handle) return handle.tern.close();
	// The WebKit host is omp's own process whoever asked: it stops with its last tab, `kill` or not.
	if ("webkit" in handle) return await handle.webkit.close();
	const kind = handle.kind.kind;
	if (kind === "headless" && handle.sharedDaemon) {
		// The daemon owns the Chromium; drop only our CDP connection and lease (stopping the unit would tear down every
		// other session's tabs). It dies after the project's last lease, when unreachable after a failed tab cleanup
		// (`stopSharedBrowserIfUnreachable`), or on an explicit stop (`write proc://<name>/kill`).
		disconnect(handle, "shared");
		await handle.daemonLease?.release();
		return;
	}
	if (kind === "headless") {
		if (handle.browser.connected) {
			await closeLaunchedBrowser({ browser: handle.browser, userDataDir: handle.userDataDir });
		}
		// OMP owns the profile directory (our explicit --user-data-dir disables puppeteer's cleanup); tolerant of the
		// Windows lock-held window (issue #7058).
		if (handle.userDataDir) await removeUserDataDir(handle.userDataDir);
		return;
	}
	// A cloud session is omp's and billed until released, whoever asked and with or without `kill`.
	if (kind === "cloud") {
		disconnect(handle, "cloud");
		await handle.cloud?.release();
		return;
	}
	// Connected and relay browsers belong to the user: drop our CDP link, never kill.
	if (kind === "connected" || kind === "relay") {
		disconnect(handle, "remote");
		await handle.daemonLease?.release();
		return;
	}
	disconnect(handle, "spawned");
	// A discovered CDP PID is borrowed, not ours to kill on close or abort.
	const { subprocess, cdpUrl } = handle;
	if (!subprocess || hasExited(subprocess)) return;
	if (opts.kill) {
		await gracefulKillTreeOnce(subprocess.pid);
		return;
	}
	// Left running for reattach, but still omp's: its session's end or process exit terminates it (issue #15953).
	if (cdpUrl) parkSpawnedApp(handle.key, { subprocess, cdpUrl, ownerId: opts.ownerId });
	else await gracefulKillTreeOnce(subprocess.pid);
}

/**
 * Attach to the project-shared daemon-supervised Chromium. Failures surface as `ToolError`: a CLI-host process never
 * falls back to a private Chromium, so a broken daemon cannot quietly recreate per-process launch storms.
 */
async function openSharedHeadlessHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "headless" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const vp = opts.viewport ?? DEFAULT_VIEWPORT;
	let lease: UnitLease | undefined;
	try {
		const shared = await ensureSharedBrowser({
			projectDir: opts.cwd,
			headless: kind.headless,
			viewport: vp,
			signal: opts.signal,
		});
		lease = shared.lease;
		const browser = await connectPuppeteer(await loadPuppeteer(), {
			browserWSEndpoint: shared.wsEndpoint,
			defaultViewport: kind.headless
				? {
						width: vp.width,
						height: vp.height,
						deviceScaleFactor: vp.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
					}
				: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		// Attaching is the natural point to sweep targets left by omp processes that died without teardown; detached so
		// a slow reap never delays the open (issue #10022).
		void reapOrphanSharedTargets(browser, { projectDir: shared.projectDir, daemonName: shared.daemonName });
		return puppeteerHandle(kind, browser, {
			wsEndpoint: shared.wsEndpoint,
			pid: shared.pid,
			sharedDaemon: { name: shared.daemonName, projectDir: shared.projectDir },
			daemonLease: shared.lease,
		});
	} catch (err) {
		await lease?.release();
		if (err instanceof ToolAbortError || err instanceof ToolError) throw err;
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");
		throw new ToolError(`Shared browser attach failed: ${errorMessage(err)}`);
	}
}

/** Test-only accessor for the module-global browsers map. */
export function getBrowsersMapForTest(): ReadonlyMap<string, BrowserHandle> {
	return browsers;
}
