import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import {
	$which,
	compareVersions,
	getPuppeteerDir,
	isEnoent,
	isRecord,
	logger,
	postmortem,
	removeSyncWithRetries,
	removeWithRetries,
	toError,
	untilAborted,
	WhichCachePolicy,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import type * as BrowsersNs from "@oh-my-pi/pi-utils/browsers";
import { chromeUserAgent } from "@oh-my-pi/pi-utils/headers";
import type { BunFile } from "bun";
import type {
	Browser,
	CDPSession,
	Connection,
	ConnectOptions,
	Device,
	JSHandle,
	NetworkConditions,
	Page,
	default as Puppeteer,
	TimeoutError,
	Target,
	Viewport,
} from "puppeteer-core";
import stealthTamperingScript from "../puppeteer/00_stealth_tampering.txt" with { type: "text" };
import stealthActivityScript from "../puppeteer/01_stealth_activity.txt" with { type: "text" };
import stealthHairlineScript from "../puppeteer/02_stealth_hairline.txt" with { type: "text" };
import stealthBotdScript from "../puppeteer/03_stealth_botd.txt" with { type: "text" };
import stealthIframeScript from "../puppeteer/04_stealth_iframe.txt" with { type: "text" };
import stealthWebglScript from "../puppeteer/05_stealth_webgl.txt" with { type: "text" };
import stealthScreenScript from "../puppeteer/06_stealth_screen.txt" with { type: "text" };
import stealthFontsScript from "../puppeteer/07_stealth_fonts.txt" with { type: "text" };
import stealthAudioScript from "../puppeteer/08_stealth_audio.txt" with { type: "text" };
import stealthLocaleScript from "../puppeteer/09_stealth_locale.txt" with { type: "text" };
import stealthPluginsScript from "../puppeteer/10_stealth_plugins.txt" with { type: "text" };
import stealthHardwareScript from "../puppeteer/11_stealth_hardware.txt" with { type: "text" };
import stealthCodecsScript from "../puppeteer/12_stealth_codecs.txt" with { type: "text" };
import stealthWorkerScript from "../puppeteer/13_stealth_worker.txt" with { type: "text" };
import { ToolError } from "../tool-errors";
import { withDownload } from "../../downloads/activity";
import { TOOL_TIMEOUTS } from "../tool-timeouts";
import {
	findUserDataDirInArgs,
	gracefulKillTreeOnce,
	keptProfileCacheArgs,
	killTreeOnce,
	probeCdpResponse,
} from "./attach";

export const DEFAULT_VIEWPORT = { width: 1365, height: 768, deviceScaleFactor: 1.25 };

/** Short handshake budget for launch and registry connections. */
export const BROWSER_PROTOCOL_TIMEOUT_MS = 60_000;

/**
 * Keep CDP requests alive through the largest browser call budget; the
 * supervisor owns the execution deadline and recovers a stalled worker.
 */
export const BROWSER_PAGE_PROTOCOL_TIMEOUT_MS = TOOL_TIMEOUTS.browser.max * 1000 + 1_000;
const ENABLE_AUTOMATION_FLAG = "--enable-automation";
// Automation-tell launch flags that puppeteer-core adds by default. We suppress
// them via `ignoreDefaultArgs` (the supported escape hatch) to mirror xxxx's
// chromiumSwitches patch. `--enable-automation` is the loudest: it normally sets
// navigator.webdriver=true and shows the "controlled by automated software" infobar.
// Edge is the launch-stability exception: it can exit before CDP opens when this
// default flag is stripped, so Edge keeps Puppeteer's flag while our explicit
// `--disable-blink-features=AutomationControlled` launch arg still handles
// navigator.webdriver.
// `ignoreDefaultArgs` does exact-string matching, so each entry must be a flag that
// puppeteer emits verbatim. The default `--disable-features=...` string can't be
// matched this way; it is neutralized in the puppeteer-core patch (ChromeLauncher).
const STEALTH_IGNORE_DEFAULT_ARGS = [
	ENABLE_AUTOMATION_FLAG,
	"--disable-extensions",
	"--disable-default-apps",
	"--disable-component-extensions-with-background-pages",
	"--disable-popup-blocking",
	"--disable-client-side-phishing-detection",
	"--allow-pre-commit-input",
	"--disable-ipc-flooding-protection",
	"--metrics-recording-only",
];

function isMicrosoftEdgeExecutable(executablePath: string | undefined): boolean {
	if (!executablePath) return false;
	const normalizedPath = executablePath.replaceAll("\\", "/").toLowerCase();
	const executableName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
	// Windows ships every channel as msedge.exe; macOS bundles use "Microsoft Edge[ Beta|Dev|Canary]",
	// Linux packages "microsoft-edge[-stable|-beta|-dev]".
	return executableName === "msedge.exe" || /^microsoft[ -]edge(?:$|[ -])/.test(executableName);
}

/**
 * Puppeteer default args to pass as `ignoreDefaultArgs` so Chromium does not run in
 * automation mode. Used by the browser tool and the sign-in browser, where Google
 * rejects automation-controlled browsers as insecure.
 */
export function stealthIgnoreDefaultArgs(executablePath: string | undefined): string[] {
	if (!isMicrosoftEdgeExecutable(executablePath)) return [...STEALTH_IGNORE_DEFAULT_ARGS];
	return STEALTH_IGNORE_DEFAULT_ARGS.filter(arg => arg !== ENABLE_AUTOMATION_FLAG);
}

/** Launch arg that keeps `navigator.webdriver` false; pair with {@link stealthIgnoreDefaultArgs}. */
export const DISABLE_AUTOMATION_CONTROLLED_ARG = "--disable-blink-features=AutomationControlled";

/**
 * Chromium switches that keep every renderer at normal scheduling priority. On macOS, Chromium up
 * to M152 moves the renderers of background tabs and spare processes into the Darwin background
 * band (priority 4) behind `MacAllowBackgroundingRenderProcesses`, ignoring Puppeteer's
 * `--disable-renderer-backgrounding`. On a busy host the kernel then barely runs them: Tracing.start
 * waits out Chromium's 10s ack timeout for them, and CDP calls into a tab opened beside another
 * stall. Unknown feature names are ignored, so builds without the feature are unaffected; Puppeteer
 * merges every `--disable-features` switch it is given.
 */
export const RENDERER_PRIORITY_ARGS: readonly string[] =
	process.platform === "darwin" ? ["--disable-features=MacAllowBackgroundingRenderProcesses"] : [];

const STEALTH_ACCEPT_LANGUAGE = "en-US,en";
/** The language the stealth override claims first, which `Intl` must agree with. */
const STEALTH_LOCALE = STEALTH_ACCEPT_LANGUAGE.split(",")[0]!;

const USER_AGENT_TARGET_TIMEOUT_MS = 5_000;
// Dedicated workers inherit their page's override; shared and service workers are targets of their own.
const USER_AGENT_TARGET_TYPES = new Set(["page", "webview", "background_page", "shared_worker", "service_worker"]);

/**
 * Height a stock Chrome window spends on its tab strip and toolbar. Headless draws none, so its
 * window is this much taller than the emulated viewport, keeping `outerHeight` above `innerHeight`
 * as in a real browser.
 */
const BROWSER_CHROME_HEIGHT = 88;

/**
 * `--screen-info` value for headless Chromium, which otherwise reports an 800x600 screen smaller
 * than its own window. Models a common display of the platform the user agent claims (Linux hosts
 * claim Windows). Its menu bar or taskbar inset shows in `screen.availHeight` only on pages without
 * viewport emulation, which reports the whole screen as available.
 */
function headlessScreenInfo(window: { width: number; height: number }, platform: NodeJS.Platform): string {
	// MacBook Pro 16" default scaled mode under its menu bar; a 1440p monitor at 125% above the taskbar.
	const mac = platform === "darwin";
	const reserved = mac ? 38 : 48;
	const width = Math.max(mac ? 1728 : 2048, window.width);
	const height = Math.max(mac ? 1117 : 1152, window.height + reserved);
	return `--screen-info={0,0 ${width}x${height} ${mac ? "workAreaTop" : "workAreaBottom"}=${reserved}}`;
}
/** How long a pipe-launched Chromium may take to publish its DevTools port after launch. */
const DEVTOOLS_ACTIVE_PORT_TIMEOUT_MS = 10_000;
/** Upper bound on `browser.close()`, which resolves only once Chromium exits; a wedged one never does (issue #5260). */
const HEADLESS_CLOSE_TIMEOUT_MS = 5_000;

/**
 * Lazy-import puppeteer while hiding the user's cwd from cosmiconfig. The
 * import must not change the filesystem cwd: it is awaited and callers
 * continue running on the main thread while it is pending.
 */
let puppeteerCwdFailed = false;
let puppeteerCwdFailure: unknown;
let jsHandleConstructor: typeof JSHandle | undefined;
let timeoutErrorConstructor: typeof TimeoutError | undefined;
/** Puppeteer exports `TargetCloseError` at runtime but leaves it out of its public types. */
let targetCloseErrorConstructor: unknown;
let knownDevices: Readonly<Record<string, Device>> | undefined;
let predefinedNetworkConditions: Readonly<Record<string, NetworkConditions>> | undefined;

/** Identify handles using the lazily loaded Puppeteer instance without triggering an early import. */
export function isPuppeteerHandle(value: unknown): value is JSHandle {
	return jsHandleConstructor !== undefined && value instanceof jsHandleConstructor;
}

/**
 * Recognize Puppeteer's `TimeoutError` by class identity: release builds minify class names,
 * so its `name` reads like `Og` there and never equals "TimeoutError".
 */
export function isPuppeteerTimeout(error: unknown): boolean {
	return timeoutErrorConstructor !== undefined && error instanceof timeoutErrorConstructor;
}

/** Recognize Puppeteer's error for a command whose session closed under it, by class identity like {@link isPuppeteerTimeout}. */
export function isPuppeteerTargetClose(error: unknown): boolean {
	return typeof targetCloseErrorConstructor === "function" && error instanceof targetCloseErrorConstructor;
}

/**
 * Build Puppeteer's `TimeoutError` for a deadline omp enforces in place of one of Puppeteer's waits.
 * Its `name` stays "TimeoutError" in release builds: back/forward/reload pass this error to the agent's cell as is.
 */
export function puppeteerTimeoutError(message: string): Error {
	if (!timeoutErrorConstructor) throw new Error("Puppeteer is not loaded");
	const error = new timeoutErrorConstructor(message);
	error.name = "TimeoutError";
	return error;
}
async function importPuppeteerWithSafeCwd(safeDir: string): Promise<typeof Puppeteer> {
	const cwdDescriptor = Object.getOwnPropertyDescriptor(process, "cwd");
	if (!cwdDescriptor || typeof cwdDescriptor.value !== "function") {
		throw new Error("Unable to safely override process.cwd for Puppeteer import");
	}

	try {
		Object.defineProperty(process, "cwd", { ...cwdDescriptor, value: () => safeDir });
	} catch (overrideFailure) {
		puppeteerCwdFailed = true;
		puppeteerCwdFailure = overrideFailure;
		throw overrideFailure;
	}
	let loaded: typeof Puppeteer | undefined;
	let importFailure: unknown;
	let importFailed = false;
	let restorationFailure: unknown;
	let restorationFailed = false;
	try {
		try {
			// Dynamic import is intentional: Puppeteer probes cwd during module initialization.
			const module = await import("puppeteer-core");
			loaded = module.default;
			jsHandleConstructor = module.JSHandle;
			timeoutErrorConstructor = module.TimeoutError;
			targetCloseErrorConstructor = Reflect.get(module, "TargetCloseError");
			knownDevices = module.KnownDevices;
			predefinedNetworkConditions = module.PredefinedNetworkConditions;
		} catch (error) {
			importFailed = true;
			importFailure = error;
		}
	} finally {
		try {
			Object.defineProperty(process, "cwd", cwdDescriptor);
		} catch (error) {
			restorationFailed = true;
			restorationFailure = error;
		}
	}
	if (restorationFailed) {
		const failure = importFailed
			? new AggregateError([importFailure, restorationFailure], "Puppeteer import and cwd restoration failed")
			: restorationFailure;
		puppeteerCwdFailed = true;
		puppeteerCwdFailure = failure;
		throw failure;
	}
	if (importFailed) throw importFailure;
	return loaded!;
}

let puppeteerModule: typeof Puppeteer | undefined;
let puppeteerLoadPromise: Promise<typeof Puppeteer> | undefined;
async function loadPuppeteerImport(safeDir: string, prepareSafeDir: boolean): Promise<typeof Puppeteer> {
	if (puppeteerCwdFailed) throw puppeteerCwdFailure;
	let loading = puppeteerLoadPromise;
	if (!loading) {
		loading = (async () => {
			if (prepareSafeDir) await Bun.write(path.join(safeDir, "package.json"), "{}");
			return importPuppeteerWithSafeCwd(safeDir);
		})();
		puppeteerLoadPromise = loading;
	}
	try {
		return await loading;
	} finally {
		if (puppeteerLoadPromise === loading) puppeteerLoadPromise = undefined;
	}
}

export async function loadPuppeteer(): Promise<typeof Puppeteer> {
	if (puppeteerModule) return puppeteerModule;
	const loaded = await loadPuppeteerImport(getPuppeteerDir(), true);
	puppeteerModule = loaded;
	return loaded;
}

let puppeteerModuleWorker: typeof Puppeteer | undefined;
export async function loadPuppeteerInWorker(safeDir: string): Promise<typeof Puppeteer> {
	if (puppeteerModuleWorker) return puppeteerModuleWorker;
	const loaded = await loadPuppeteerImport(safeDir, false);
	puppeteerModuleWorker = loaded;
	return loaded;
}

/** Normalize transport event rejections before they cross browser or worker boundaries. */
export async function connectPuppeteer(puppeteer: typeof Puppeteer, options: ConnectOptions): Promise<Browser> {
	try {
		return await puppeteer.connect(options);
	} catch (error) {
		// The WebSocket transports can reject with ErrorEvent rather than Error.
		// Its message includes the actual debugger endpoint and handshake failure.
		const failure =
			!(error instanceof Error) && isRecord(error) && typeof error.message === "string"
				? new Error(error.message, { cause: error })
				: toError(error);
		// Bun's `ws` shim (1.4.4+) rejects a refused upgrade with only "Unexpected server response: <status>";
		// name the debugger endpoint the way Bun's native WebSocket error does.
		if (failure.message.startsWith("Unexpected server response: ")) {
			const endpoint =
				options.browserWSEndpoint ??
				(options.browserURL && (await debuggerEndpointOf(options.browserURL))) ??
				options.browserURL;
			if (endpoint)
				throw new Error(`WebSocket connection to '${endpoint}' failed: ${failure.message}`, { cause: failure });
		}
		throw failure;
	}
}

/** The `webSocketDebuggerUrl` a CDP HTTP endpoint advertises, or undefined when it does not answer with one. */
async function debuggerEndpointOf(browserURL: string): Promise<string | undefined> {
	const response = await probeCdpResponse(`${browserURL.replace(/\/+$/, "")}/json/version`, { timeoutMs: 1500 });
	if (response?.status !== 200) return undefined;
	try {
		const parsed: unknown = JSON.parse(response.body);
		return isRecord(parsed) && typeof parsed.webSocketDebuggerUrl === "string"
			? parsed.webSocketDebuggerUrl
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The connection's root session, which answers browser-level `Target.*` commands. The omp relay serves
 * those but exposes no attachable browser target, so `browser.target().createCDPSession()` fails there.
 */
export function browserConnection(browser: Browser): Connection {
	// Puppeteer's CDP browser keeps its connection behind an internal getter.
	const connection = "_connection" in browser ? browser._connection : undefined;
	if (!isCdpConnection(connection)) throw new ToolError("Puppeteer browser exposes no CDP connection");
	return connection;
}

function isCdpConnection(value: unknown): value is Connection {
	return isRecord(value) && typeof value.send === "function" && typeof value.createSession === "function";
}

/** CDP target id; puppeteer keeps it private (`_targetId`). */
export function privateTargetId(target: Target): string | undefined {
	const raw = target as unknown as { _targetId?: unknown };
	return typeof raw._targetId === "string" ? raw._targetId : undefined;
}

/** CDP target id of `target`: Puppeteer's private field when present, else `Target.getTargetInfo`. */
export async function targetIdForTarget(target: Target, options?: { allowEmpty?: boolean }): Promise<string> {
	const fastTargetId = privateTargetId(target);
	if (fastTargetId || (fastTargetId === "" && options?.allowEmpty)) return fastTargetId;
	const session = await target.createCDPSession();
	try {
		const info = (await session.send("Target.getTargetInfo")) as { targetInfo?: { targetId?: string } };
		if (info.targetInfo?.targetId) return info.targetInfo.targetId;
		throw new ToolError("Target id unavailable from CDP target info");
	} finally {
		await session.detach().catch(() => undefined);
	}
}

/** CDP target id of `page`'s target. */
export async function targetIdForPage(page: Page): Promise<string> {
	return await targetIdForTarget(page.target(), { allowEmpty: true });
}

/** Return device descriptors from the already-loaded Puppeteer module. */
export function loadedKnownDevices(): Readonly<Record<string, Device>> {
	if (!knownDevices) throw new ToolError("Puppeteer device descriptors are not loaded");
	return knownDevices;
}

/** Return network presets from the already-loaded Puppeteer module. */
export function loadedNetworkConditions(): Readonly<Record<string, NetworkConditions>> {
	if (!predefinedNetworkConditions) throw new ToolError("Puppeteer network presets are not loaded");
	return predefinedNetworkConditions;
}

let browsersModule: typeof BrowsersNs | undefined;
async function loadBrowsers(): Promise<typeof BrowsersNs> {
	if (!browsersModule) {
		browsersModule = await import("@oh-my-pi/pi-utils/browsers");
	}
	return browsersModule;
}

/**
 * Resolve the Chromium executable puppeteer will launch.
 *
 * `PUPPETEER_EXECUTABLE_PATH` always wins. On macOS the isolated Chrome for
 * Testing binary is preferred over a detected system Chrome: a headless
 * daemon launched from a system `Google Chrome.app` bundle shares its
 * LaunchServices bundle identity (`com.google.Chrome`), so macOS can deliver
 * the user's open-URL Apple Events to the daemon and silently swallow their
 * link clicks (#8673). Chrome for Testing uses a dedicated bundle id
 * (`com.google.chrome.for.testing`) that is never a user's default handler;
 * system Chrome is used on macOS only when Chrome for Testing cannot be
 * obtained. Other platforms keep the download-avoiding system Chrome
 * preference and fall back to Chrome for Testing, except where Chrome for
 * Testing ships no build (linux/arm64): there a missing system Chromium is a
 * tool error naming what to install. The managed browser is
 * cached under ~/.omp/puppeteer (getPuppeteerDir). Returns undefined when
 * platform detection fails (puppeteer default resolution takes over).
 * Exported so real-browser tests can probe launchability and skip on hosts
 * missing Chrome's system libraries.
 */
let chromiumExecutablePromise: Promise<string | undefined> | undefined;
export async function ensureChromiumExecutable(): Promise<string | undefined> {
	const envPath = process.env.PUPPETEER_EXECUTABLE_PATH;
	if (envPath) return envPath;
	// macOS: never route a background daemon through the user's GUI Chrome
	// bundle; prefer the isolated Chrome for Testing binary instead (#8673).
	const preferManagedChromium = process.platform === "darwin";
	if (!preferManagedChromium) {
		const sysChrome = await resolveSystemChromium();
		if (sysChrome) return sysChrome;
		if (!(await chromeForTestingShips())) {
			throw new ToolError(
				`No Chrome or Chromium is installed, and ${NO_CHROME_FOR_TESTING_BUILD}. ${CHROMIUM_INSTALL_HINT}`,
			);
		}
	}

	// Another session may delete the managed build this one resolved after taking up its replacement:
	// resolve the replacement, once, so a path that stays missing cannot loop.
	for (let attempt = 0; ; attempt++) {
		const executablePath = await resolveManagedOrFallbackChromium(preferManagedChromium);
		if (executablePath === undefined || attempt > 0 || (await Bun.file(executablePath).exists())) {
			return executablePath;
		}
		chromiumExecutablePromise = undefined;
	}
}

function resolveManagedOrFallbackChromium(preferManagedChromium: boolean): Promise<string | undefined> {
	chromiumExecutablePromise ??= ensureManagedChromium().catch(async err => {
		// Cache a successful fallback too: the open preflight and the actual
		// launch both resolve the executable. Otherwise an unavailable download
		// is retried inside the open deadline immediately after preflight.
		if (preferManagedChromium) {
			const sysChrome = await resolveSystemChromium();
			if (sysChrome) {
				logger.warn(
					"Chrome for Testing unavailable; falling back to the system Chrome bundle. On macOS this can let the " +
						"headless browser daemon capture your link clicks (#8673). Set PUPPETEER_EXECUTABLE_PATH to a " +
						"dedicated Chromium to avoid this.",
					{ path: sysChrome, error: (err as Error).message },
				);
				return sysChrome;
			}
		}
		chromiumExecutablePromise = undefined;
		throw new ToolError(
			`Failed to install Chromium for puppeteer: ${(err as Error).message}. ` +
				"Set PUPPETEER_EXECUTABLE_PATH to use an existing Chrome/Chromium binary, or install one manually.",
		);
	});
	return chromiumExecutablePromise;
}

/**
 * Resolve the executable for interactive sign-in windows. Microsoft Edge needs
 * Puppeteer's `--enable-automation` to launch (see {@link stealthIgnoreDefaultArgs}),
 * and Google sign-in rejects automation-controlled browsers, so an Edge
 * resolution is replaced with Chrome for Testing.
 *
 * Throws when Edge is the only local browser and Chrome for Testing cannot be installed.
 */
export async function ensureSignInChromiumExecutable(): Promise<string | undefined> {
	const executablePath = await ensureChromiumExecutable();
	if (!isMicrosoftEdgeExecutable(executablePath)) return executablePath;
	try {
		return await ensureManagedChromium();
	} catch (err) {
		throw new Error(
			`Browser sign-in cannot use Microsoft Edge and Chrome for Testing is unavailable: ${(err as Error).message}. ` +
				"Set PUPPETEER_EXECUTABLE_PATH to a Chrome or Chromium binary.",
		);
	}
}

/** Why no Chromium can be downloaded on a host where Chrome for Testing ships none. */
export const NO_CHROME_FOR_TESTING_BUILD = "Chrome for Testing ships no linux/arm64 build to download";

/** What to do on a host with no launchable Chromium. */
export const CHROMIUM_INSTALL_HINT =
	"Install Chromium with the system package manager (e.g. `apt-get install chromium`), or set PUPPETEER_EXECUTABLE_PATH to an existing Chrome/Chromium binary.";

/** Whether Chrome for Testing publishes a build for this host; it has none for linux/arm64. */
async function chromeForTestingShips(): Promise<boolean> {
	const browsers = await loadBrowsers();
	return browsers.detectBrowserPlatform() !== browsers.BrowserPlatform.LINUX_ARM;
}

/**
 * Where the Chromium {@link ensureChromiumExecutable} launches comes from: `installed` when one is on disk
 * (`PUPPETEER_EXECUTABLE_PATH`, a system Chrome where one is preferred, a cached Chrome for Testing, or
 * puppeteer's own resolution when platform detection fails), `download` when Chrome for Testing must be
 * downloaded first, `unavailable` when nothing is installed and Chrome for Testing ships no build here.
 */
export type ChromiumAvailability = "installed" | "download" | "unavailable";

/** How {@link ensureChromiumExecutable} would obtain Chromium on this host, without downloading or launching it. */
export async function chromiumAvailability(): Promise<ChromiumAvailability> {
	if (process.env.PUPPETEER_EXECUTABLE_PATH) return "installed";
	if (process.platform !== "darwin" && (await resolveSystemChromium())) return "installed";
	if (!(await chromeForTestingShips())) return "unavailable";
	const managed = await managedChromium();
	return managed === undefined || managed.installed.length > 0 ? "installed" : "download";
}

/** Chrome for Testing's per-channel release feed; every listed version has downloads for all platforms. */
const CHROME_FOR_TESTING_RELEASES_URL =
	"https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json";
// Stable ships security fixes roughly weekly; checking twice a day picks each one up within a day of release.
const CHROME_RELEASE_CHECK_INTERVAL_MS = 12 * 60 * 60_000;
const CHROME_RELEASE_CHECK_TIMEOUT_MS = 5_000;
const CHROME_BUILD_ID = /^\d+\.\d+\.\d+\.\d+$/;
// Download staging `install()` leaves behind when its process dies; a live download finishes well within this.
const STALE_BROWSER_STAGING_MS = 60 * 60_000;
// A partial download no session resumed within this long belongs to a release that has since moved on.
const STALE_PARTIAL_DOWNLOAD_MS = 7 * 24 * 60 * 60_000;

/**
 * Current Chrome for Testing Stable version, fetched at most every
 * {@link CHROME_RELEASE_CHECK_INTERVAL_MS} and recorded under `cacheDir`;
 * undefined when the feed cannot be read.
 */
async function currentStableChrome(cacheDir: string): Promise<string | undefined> {
	const record = Bun.file(path.join(cacheDir, "chrome-stable.json"));
	try {
		const cached: unknown = await record.json();
		if (
			isRecord(cached) &&
			typeof cached.version === "string" &&
			CHROME_BUILD_ID.test(cached.version) &&
			typeof cached.checkedAt === "number" &&
			Date.now() - cached.checkedAt < CHROME_RELEASE_CHECK_INTERVAL_MS
		) {
			return cached.version;
		}
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Ignoring unreadable Chrome release record", { error: toError(err).message });
	}
	try {
		const response = await fetch(CHROME_FOR_TESTING_RELEASES_URL, {
			signal: AbortSignal.timeout(CHROME_RELEASE_CHECK_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const feed: unknown = await response.json();
		const stable = isRecord(feed) && isRecord(feed.channels) ? feed.channels.Stable : undefined;
		const version = isRecord(stable) ? stable.version : undefined;
		// The version becomes a download URL and a cache path.
		if (typeof version !== "string" || !CHROME_BUILD_ID.test(version)) {
			throw new Error("feed lists no Stable version");
		}
		await Bun.write(record, JSON.stringify({ version, checkedAt: Date.now() }));
		return version;
	} catch (err) {
		logger.warn("Could not check the current Chrome for Testing release", { error: toError(err).message });
		return undefined;
	}
}

/** This host's Chrome for Testing cache under ~/.omp/puppeteer. */
interface ManagedChromium {
	browsers: typeof BrowsersNs;
	platform: BrowsersNs.BrowserPlatform;
	cacheDir: string;
	/** Build the bundled puppeteer-core pins: the oldest one omp updates to. */
	pinned: string;
	/** Builds on disk whose executable exists, newest first. */
	installed: string[];
}

/** The managed Chrome for Testing cache, read from disk; undefined when platform detection fails. */
async function managedChromium(): Promise<ManagedChromium | undefined> {
	const browsers = await loadBrowsers();
	const platform = browsers.detectBrowserPlatform();
	if (!platform) return undefined;
	const cacheDir = getPuppeteerDir();
	const { PUPPETEER_REVISIONS } = await import("puppeteer-core/internal/revisions.js");
	let entries: string[];
	try {
		entries = await fs.promises.readdir(path.join(cacheDir, "chrome"));
	} catch (err) {
		if (!isEnoent(err)) throw err;
		entries = [];
	}
	const prefix = `${platform}-`;
	const candidates = entries
		.filter(entry => entry.startsWith(prefix))
		.map(entry => entry.slice(prefix.length))
		.filter(buildId => CHROME_BUILD_ID.test(buildId));
	const present = await Promise.all(
		candidates.map(buildId => Bun.file(browsers.computeExecutablePath({ buildId, cacheDir, platform })).exists()),
	);
	const installed = candidates
		.filter((_, index) => present[index])
		.sort(compareVersions)
		.reverse();
	return { browsers, platform, cacheDir, pinned: PUPPETEER_REVISIONS.chrome, installed };
}

/** Builds to install, preferred first: the current Stable when it is newer than the pinned build, then the pin. */
async function targetBuilds(managed: ManagedChromium): Promise<string[]> {
	const stable = await currentStableChrome(managed.cacheDir);
	return stable && compareVersions(stable, managed.pinned) > 0 ? [stable, managed.pinned] : [managed.pinned];
}

function managedExecutable({ browsers, cacheDir, platform }: ManagedChromium, buildId: string): string {
	return browsers.computeExecutablePath({ buildId, cacheDir, platform });
}

/**
 * Delete installed builds older than `current` that no process runs, and download staging a dead install left
 * behind. A build still running (another omp session's browser) stays until a later launch finds it idle.
 */
async function pruneChromeBuilds(managed: ManagedChromium, current: string): Promise<void> {
	for (const buildId of managed.installed) {
		if (compareVersions(buildId, current) >= 0) continue;
		// The OS reports a running executable by its resolved path; a symlink in the cache path would hide it.
		let executable: string;
		try {
			executable = await fs.promises.realpath(managedExecutable(managed, buildId));
		} catch {
			continue;
		}
		if (Process.fromPath(executable).length > 0) continue;
		const dir = path.join(managed.cacheDir, "chrome", `${managed.platform}-${buildId}`);
		// Moving the build out first deletes it whole or not at all: Windows refuses to move a directory whose
		// executable runs, where a recursive delete would strip the files a running browser loads later.
		const doomed = path.join(managed.cacheDir, `.browser-outdated-${process.pid}-${crypto.randomUUID()}`);
		try {
			await fs.promises.rename(dir, doomed);
		} catch (err) {
			logger.debug("Outdated Chrome for Testing build still in use", { dir, error: toError(err).message });
			continue;
		}
		try {
			await fs.promises.rm(doomed, { recursive: true, force: true });
		} catch (err) {
			logger.debug("Could not remove an outdated Chrome for Testing build", { doomed, error: toError(err).message });
		}
	}
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(managed.cacheDir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.name.startsWith(".browser-")) continue;
		const staging = path.join(managed.cacheDir, entry.name);
		// A partial download waits for the next install to resume it, unless it has been abandoned.
		const staleAfter = entry.name.startsWith(managed.browsers.PARTIAL_BROWSER_DOWNLOAD_PREFIX)
			? STALE_PARTIAL_DOWNLOAD_MS
			: STALE_BROWSER_STAGING_MS;
		try {
			const { mtimeMs } = await fs.promises.stat(staging);
			if (Date.now() - mtimeMs < staleAfter) continue;
			await fs.promises.rm(staging, { recursive: true, force: true });
		} catch (err) {
			logger.debug("Could not remove stale browser download staging", { staging, error: toError(err).message });
		}
	}
}

/**
 * Download the current Stable build in the background when it is newer than `current`. The running session keeps
 * `current`; the new build is launched once a later session resolves Chromium, or this one finds `current` deleted.
 */
async function updateManagedChromium(managed: ManagedChromium, current: string): Promise<void> {
	const [buildId] = await targetBuilds(managed);
	if (compareVersions(buildId, current) <= 0) return;
	logger.debug("Downloading a Chromium update in the background", { current, buildId });
	await managed.browsers.install({ buildId, cacheDir: managed.cacheDir, platform: managed.platform });
	logger.debug("Chromium update ready for the next browser launch", { buildId });
}

let managedChromiumPromise: Promise<string | undefined> | undefined;
/**
 * Chrome for Testing under ~/.omp/puppeteer; undefined when platform detection fails.
 *
 * A session launches the newest installed build and keeps it: a pinned build ages with the omp release and runs
 * pages with publicly known renderer bugs, so newer Stable releases are downloaded in the background and taken up
 * by the next session. Only the first install downloads before launch. Older builds are deleted once no process
 * runs them.
 */
async function ensureManagedChromium(): Promise<string | undefined> {
	const cached = managedChromiumPromise;
	if (cached) {
		const executablePath = await cached;
		if (executablePath === undefined || (await Bun.file(executablePath).exists())) return executablePath;
		// Another session deleted this build after taking up its replacement: take it up too.
		if (managedChromiumPromise === cached) managedChromiumPromise = undefined;
	}
	managedChromiumPromise ??= resolveManagedChromium().catch(err => {
		managedChromiumPromise = undefined;
		throw err;
	});
	return await managedChromiumPromise;
}

async function resolveManagedChromium(): Promise<string | undefined> {
	const managed = await managedChromium();
	if (!managed) {
		logger.warn("Could not detect browser platform; relying on puppeteer default resolution");
		return undefined;
	}
	const current = managed.installed[0];
	if (current) {
		// `bun test` shares the developer's real cache: never delete or download builds behind its back.
		if (isBunTestRuntime()) return managedExecutable(managed, current);
		await pruneChromeBuilds(managed, current);
		updateManagedChromium(managed, current).catch(err => {
			logger.warn("Chromium update failed; the installed build stays in use", {
				current,
				error: toError(err).message,
			});
		});
		return managedExecutable(managed, current);
	}

	const { browsers, platform, cacheDir } = managed;
	// Tests install the build the bundled puppeteer-core pins, without reading the release feed.
	const builds = isBunTestRuntime() ? [managed.pinned] : await targetBuilds(managed);
	for (const [index, buildId] of builds.entries()) {
		logger.warn("Downloading Chromium for puppeteer (first browser use)", { buildId, platform, cacheDir });
		try {
			await withDownload("Chromium", tracker =>
				browsers.install({
					buildId,
					cacheDir,
					platform,
					downloadProgressCallback: ({ downloadedBytes, totalBytes }) => {
						if (totalBytes <= 0) {
							tracker.update({ loaded: downloadedBytes });
							return;
						}
						// The archive is unpacked after the last byte arrives.
						tracker.update(
							downloadedBytes >= totalBytes
								? { loaded: downloadedBytes, total: totalBytes, detail: "extracting" }
								: { loaded: downloadedBytes, total: totalBytes },
						);
					},
				}),
			);
		} catch (err) {
			if (index === builds.length - 1) throw err;
			logger.warn("Chromium download failed; trying the pinned build", { buildId, error: toError(err).message });
			continue;
		}
		return managedExecutable(managed, buildId);
	}
	throw new Error("No Chromium build to install");
}

// Only a found browser is cached: one installed after a miss (as the missing-browser error advises) is picked up.
let resolvedChromium: string | undefined;

function isExecutableFile(p: string): boolean {
	try {
		const st = fs.statSync(p);
		if (!st.isFile()) return false;
		if (process.platform === "win32") return true;
		fs.accessSync(p, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function isChromiumExecutable(p: string): Promise<boolean> {
	if (!isExecutableFile(p)) return false;
	// The version probe below launches the candidate. It exists to reject
	// non-Chromium `chrome`/`chromium` wrapper scripts that appear on a Linux
	// PATH (ecb22957, "validate Linux browser executables"). On Windows and
	// macOS the candidates are fixed GUI application paths, not PATH wrappers,
	// and executing them is harmful: a GUI `chrome.exe --version` does not print
	// to a detached stdout and can hand off to the user's running instance,
	// opening/activating a normal browser window (#8445). Confine the probe to
	// Linux and trust the executable-file check elsewhere.
	if (process.platform !== "linux") return true;
	try {
		const probeTimeoutMs = 3000;
		const proc = Bun.spawn([p, "--version"], {
			stdout: "pipe",
			stderr: "ignore",
			signal: AbortSignal.timeout(probeTimeoutMs),
			killSignal: "SIGKILL",
		});
		const stdout = await Promise.race([
			new Response(proc.stdout).text(),
			Bun.sleep(probeTimeoutMs + 500).then(() => null),
		]);
		if (stdout === null) return false;
		await proc.exited;
		return proc.exitCode === 0 && /Chrom|Edg/i.test(stdout);
	} catch {
		return false;
	}
}

const chromiumMajorVersions = new Map<string, Promise<number | undefined>>();

/**
 * Major version of a Chromium executable, read from its bundle metadata without opening a window:
 * the macOS bundle's Info.plist, the version directory beside a Windows `chrome.exe`, and
 * `--version` on Linux (the same probe {@link isChromiumExecutable} runs). Undefined when unknown.
 */
function chromiumMajorVersion(executablePath: string): Promise<number | undefined> {
	let version = chromiumMajorVersions.get(executablePath);
	if (!version) {
		version = readChromiumVersion(executablePath).then(
			text => Number.parseInt(text?.match(/(\d+)\.\d+\.\d+\.\d+/)?.[1] ?? "", 10) || undefined,
			() => undefined,
		);
		chromiumMajorVersions.set(executablePath, version);
	}
	return version;
}

async function readChromiumVersion(executablePath: string): Promise<string | undefined> {
	if (process.platform === "darwin") {
		const contents = executablePath.match(/^(.*\.app\/Contents)\//)?.[1];
		if (!contents) return undefined;
		const plist = await Bun.file(path.join(contents, "Info.plist")).text();
		return plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
	}
	if (process.platform === "win32") {
		const entries = await fs.promises.readdir(path.dirname(executablePath));
		return entries
			.filter(entry => /^\d+\.\d+\.\d+\.\d+$/.test(entry))
			.sort(compareVersions)
			.at(-1);
	}
	const proc = Bun.spawn([executablePath, "--version"], {
		stdout: "pipe",
		stderr: "ignore",
		signal: AbortSignal.timeout(3000),
		killSignal: "SIGKILL",
	});
	const stdout = await new Response(proc.stdout).text();
	return (await proc.exited) === 0 ? stdout : undefined;
}

/**
 * `--user-agent` switch carrying the desktop Chrome user agent omp presents (Linux hosts present
 * Windows, as {@link resolveUserAgentOverride} does). Shared and service workers ignore CDP user
 * agent overrides and would otherwise report `HeadlessChrome`. Empty for Edge, whose user agent
 * names Edge, and for executables whose version is unknown.
 */
async function userAgentArgs(executablePath: string | undefined): Promise<string[]> {
	if (!executablePath || isMicrosoftEdgeExecutable(executablePath)) return [];
	const major = await chromiumMajorVersion(executablePath);
	if (!major) return [];
	return [`--user-agent=${chromeUserAgent(process.platform === "darwin" ? "macos" : "windows", major)}`];
}

/** Flatpak application id published by the Ungoogled Chromium project. */
const UNGOOGLED_CHROMIUM_FLATPAK_ID = "io.github.ungoogled_software.ungoogled_chromium";

function systemChromiumCandidates(
	platform: NodeJS.Platform = process.platform,
	home = os.homedir(),
	which: (name: string) => string | null | undefined = name => $which(name, { cache: WhichCachePolicy.Fresh }),
): string[] {
	const candidates: string[] = [];
	switch (platform) {
		case "darwin": {
			for (const root of ["/Applications", path.join(home, "Applications")]) {
				candidates.push(
					path.join(root, "Google Chrome.app/Contents/MacOS/Google Chrome"),
					path.join(root, "Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"),
					path.join(root, "Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev"),
					path.join(root, "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
					path.join(root, "Chromium.app/Contents/MacOS/Chromium"),
					path.join(root, "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
				);
			}
			break;
		}
		case "linux": {
			const names = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome"];
			for (const name of names) {
				const found = which(name);
				if (found) candidates.push(found);
			}
			candidates.push(
				"/usr/bin/google-chrome-stable",
				"/usr/bin/google-chrome",
				"/usr/bin/chromium",
				"/usr/bin/chromium-browser",
				"/snap/bin/chromium",
				"/var/lib/flatpak/exports/bin/com.google.Chrome",
				"/var/lib/flatpak/exports/bin/org.chromium.Chromium",
			);
			let onNixos = false;
			try {
				onNixos = fs.existsSync("/etc/NIXOS");
			} catch {}
			if (onNixos) {
				candidates.push(path.join(home, ".nix-profile/bin/chromium"), "/run/current-system/sw/bin/chromium");
			}
			for (const name of ["ungoogled-chromium", "ungoogled-chromium-browser"]) {
				const found = which(name);
				if (found) candidates.push(found);
			}
			candidates.push(
				// Ungoogled Chromium. Distro and AUR packages that keep the plain
				// `chromium` name are already covered above; these are the paths
				// unique to it, including the system and per-user Flatpak shims.
				"/usr/bin/ungoogled-chromium",
				"/usr/bin/ungoogled-chromium-browser",
				`/var/lib/flatpak/exports/bin/${UNGOOGLED_CHROMIUM_FLATPAK_ID}`,
				path.join(home, ".local/share/flatpak/exports/bin", UNGOOGLED_CHROMIUM_FLATPAK_ID),
			);
			break;
		}
		case "win32": {
			const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
			const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
			const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData\\Local");
			candidates.push(
				path.join(programFiles, "Google\\Chrome\\Application\\chrome.exe"),
				path.join(programFilesX86, "Google\\Chrome\\Application\\chrome.exe"),
				path.join(localAppData, "Google\\Chrome\\Application\\chrome.exe"),
				path.join(programFiles, "Chromium\\Application\\chrome.exe"),
				path.join(localAppData, "Chromium\\Application\\chrome.exe"),
				path.join(programFiles, "Microsoft\\Edge\\Application\\msedge.exe"),
				path.join(programFilesX86, "Microsoft\\Edge\\Application\\msedge.exe"),
			);
			break;
		}
	}
	return candidates;
}

async function resolveSystemChromium(): Promise<string | undefined> {
	if (resolvedChromium !== undefined) return resolvedChromium;
	const seen = new Set<string>();
	for (const candidate of systemChromiumCandidates()) {
		if (!candidate || seen.has(candidate)) continue;
		seen.add(candidate);
		if (await isChromiumExecutable(candidate)) {
			resolvedChromium = candidate;
			logger.debug("Using system Chrome/Chromium", { path: candidate });
			return candidate;
		}
	}
	return undefined;
}

/**
 * How omp's own Chromium is contained while the OS sandbox is active: launched without file access
 * from `file:` pages, page downloads kept in its profile and, unless the network mode is `allow`,
 * with every request (loopback too) sent through the sandbox's egress proxy, whose host approval
 * then decides each host.
 */
export interface ChromiumSandbox {
	/** The realpath'd workspace of the sandbox runtime that contains it. */
	workspace: string;
	/** The sandbox network mode at launch. */
	network: "allow" | "allowlist";
	/** The egress proxy URL (`allowlist` mode). */
	proxyServer?: string;
}

/** Per-process launch features controlled by browser.open options. */
export interface HeadlessLaunchFeatures {
	/** Trust invalid HTTPS certificates in this Chromium process. */
	insecure?: boolean;
	/** Launch contained by the active OS sandbox. */
	sandbox?: ChromiumSandbox;
}

/** Options shared by headless Chromium consumers. */
export interface LaunchHeadlessOptions extends HeadlessLaunchFeatures {
	headless: boolean;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	/** Additional Chromium arguments merged with the centralized launch defaults. */
	args?: readonly string[];
	/** Additional exact Puppeteer default arguments to suppress. */
	ignoreDefaultArgs?: readonly string[];
}

/** Result of a headless Chromium launch. */
export interface LaunchHeadlessResult {
	browser: Browser;
	/** Browser-level WebSocket endpoint for other CDP clients, such as tab workers. */
	wsEndpoint: string;
	/**
	 * OMP-owned temporary Chromium profile directory to remove after the browser
	 * process tree exits, or `undefined` when the caller supplied its own
	 * `--user-data-dir` (which OMP must not delete).
	 */
	userDataDir?: string;
}

/**
 * Base Chromium argv shared by process-local puppeteer launches and the
 * daemon-owned shared browser unit: sandbox/stealth flags, window size, and the
 * proxy flags (the sandbox's egress proxy, else PUPPETEER_PROXY* env).
 */
export function buildHeadlessLaunchArgs(
	viewport: { width: number; height: number },
	features: HeadlessLaunchFeatures & { headless?: boolean; platform?: NodeJS.Platform } = {},
): string[] {
	const { sandbox } = features;
	const platform = features.platform ?? process.platform;
	// The emulated viewport fills a headless window minus the browser chrome it would draw.
	const window = features.headless
		? { width: viewport.width, height: viewport.height + BROWSER_CHROME_HEIGHT }
		: viewport;
	const launchArgs = [
		"--no-sandbox",
		"--disable-setuid-sandbox",
		DISABLE_AUTOMATION_CONTROLLED_ARG,
		// A `file:` page may read other local files with this; under the OS sandbox only files the sandbox lets omp read load.
		...(sandbox ? [] : ["--allow-file-access-from-files"]),
		"--hide-scrollbars",
		// Chromium 157 removed `WebMCPTesting`, which used to imply `WebMCP`.
		"--enable-features=WebMCP,WebMCPTesting,DevToolsWebMCPSupport",
		`--window-size=${window.width},${window.height}`,
		...RENDERER_PRIORITY_ARGS,
	];
	if (features.headless) launchArgs.push(headlessScreenInfo(window, platform));
	// Unified headless Chrome still owns a hidden native window; some Windows
	// builds compose it as a blank white window (Chromium 359921643). Park it
	// off the visible desktop.
	if (features.headless && platform === "win32") {
		launchArgs.push("--window-position=-10000,-10000");
	}
	if (features.insecure) launchArgs.push("--ignore-certificate-errors");
	const proxy = process.env.PUPPETEER_PROXY;
	if (sandbox?.proxyServer) {
		launchArgs.push(
			`--proxy-server=${sandbox.proxyServer}`,
			"--proxy-bypass-list=<-loopback>",
			// WebRTC would otherwise send UDP straight from this host; the proxy carries no UDP.
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			// Chromium's own update, clock and Safe Browsing key fetches would each ask the proxy's host approval.
			"--disable-component-update",
			"--disable-features=NetworkTimeServiceQuerying,SafeBrowsingHashPrefixRealTimeLookups",
		);
	} else if (proxy) {
		launchArgs.push(`--proxy-server=${proxy}`);
		// Chrome (since v72) bypasses proxies for localhost by default. When PUPPETEER_PROXY_BYPASS_LOOPBACK
		// is true, add <-loopback> so traffic to localhost reaches the proxy (e.g. for mitmdump/auth capture).
		const bypassLoopback = process.env.PUPPETEER_PROXY_BYPASS_LOOPBACK?.toLowerCase();
		if (bypassLoopback === "true" || bypassLoopback === "1" || bypassLoopback === "yes" || bypassLoopback === "on") {
			launchArgs.push("--proxy-bypass-list=<-loopback>");
		}
	}
	const ignoreCert = process.env.PUPPETEER_PROXY_IGNORE_CERT_ERRORS?.toLowerCase();
	if (
		(ignoreCert === "true" || ignoreCert === "1" || ignoreCert === "yes" || ignoreCert === "on") &&
		!launchArgs.includes("--ignore-certificate-errors")
	) {
		launchArgs.push("--ignore-certificate-errors");
	}
	return launchArgs;
}

export async function launchHeadlessBrowser(opts: LaunchHeadlessOptions): Promise<LaunchHeadlessResult> {
	const vp = opts.viewport ?? DEFAULT_VIEWPORT;
	const initialViewport = {
		width: vp.width,
		height: vp.height,
		deviceScaleFactor: vp.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
	};
	const puppeteer = await loadPuppeteer();
	const launchArgs = buildHeadlessLaunchArgs(initialViewport, {
		headless: opts.headless,
		insecure: opts.insecure,
		sandbox: opts.sandbox,
	});
	for (const arg of opts.args ?? []) {
		if (!launchArgs.includes(arg)) launchArgs.push(arg);
	}
	// Own the Chromium profile directory instead of letting puppeteer-core create
	// (and delete) a temporary one. Passing `--user-data-dir` makes puppeteer
	// treat the profile as non-temporary, so `ChromeLauncher.cleanUserDataDir`
	// becomes a no-op and can no longer reject its eager process-exit hook with an
	// unhandled EBUSY when Chromium still holds the profile lock on Windows
	// (issue #7058). `closeLaunchedBrowser` removes it on our terms instead.
	let browser: Browser | undefined;
	let userDataDir: string | undefined;
	let profileDir = findUserDataDirInArgs(launchArgs);
	if (!profileDir) {
		userDataDir = await createOwnedProfile("omp-chrome-profile-", () => browser);
		profileDir = userDataDir;
		launchArgs.push(`--user-data-dir=${userDataDir}`);
	}
	// Puppeteer picks the pipe transport from `--remote-debugging-pipe`. Chromium
	// exits when the pipe closes, so it dies with this process even on SIGKILL;
	// over a WebSocket it runs detached in its own process group and outlives
	// it. The free port serves the WebSocket that tab workers attach through.
	// A port the caller picked keeps the WebSocket launch, which fails when
	// another process holds that port; over the pipe Chromium would run on
	// without it, and the port would answer for the other process. Chromium
	// reads the port only inline: after a bare switch the value is a URL to open.
	if (!launchArgs.some(arg => arg.startsWith("--remote-debugging-port=") && Number(arg.split("=")[1]) > 0)) {
		launchArgs.push("--remote-debugging-pipe", "--remote-debugging-port=0");
	}
	const pipe = launchArgs.includes("--remote-debugging-pipe");
	const activePortFile = Bun.file(path.join(profileDir, "DevToolsActivePort"));
	try {
		// A reused profile can hold the file of a browser that was killed.
		const staleActivePort = pipe ? await readActivePort(activePortFile) : undefined;
		// Chromium resets downloads to this folder when a tab that pointed them elsewhere closes.
		if (userDataDir)
			await seedOwnedProfilePreferences(userDataDir, opts.sandbox && path.join(userDataDir, "Downloads"));
		const executablePath = await ensureChromiumExecutable();
		const callerUserAgent = launchArgs.some(arg => arg.startsWith("--user-agent="));
		const launch = async (executable: string | undefined) =>
			puppeteer.launch({
				headless: opts.headless,
				defaultViewport: opts.headless ? initialViewport : null,
				executablePath: executable,
				args: callerUserAgent ? launchArgs : [...launchArgs, ...(await userAgentArgs(executable))],
				ignoreDefaultArgs: [
					...new Set([...stealthIgnoreDefaultArgs(executable), ...(opts.ignoreDefaultArgs ?? [])]),
				],
				protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
			});
		try {
			browser = await launch(executablePath);
		} catch (error) {
			// Another session deleted this managed build between resolving and spawning it: launch its replacement.
			if (executablePath === undefined || (await Bun.file(executablePath).exists())) throw error;
			browser = await launch(await ensureChromiumExecutable());
		}
		const wsEndpoint = pipe ? await activePortEndpoint(activePortFile, staleActivePort) : browser.wsEndpoint();
		return { browser, wsEndpoint, userDataDir };
	} catch (error) {
		if (browser) await closeLaunchedBrowser({ browser, userDataDir });
		else if (userDataDir) await removeUserDataDir(userDataDir);
		throw error;
	}
}

/**
 * Close a browser {@link launchHeadlessBrowser} started, and remove its profile
 * folder when omp owns it.
 *
 * With an omp-owned `userDataDir` a graceful shutdown saves nothing that
 * survives, so the process tree is killed outright. That also
 * spares builds whose graceful shutdown never finishes (observed: Chrome for
 * Testing 150 on macOS 27 outlives both `Browser.close` and SIGTERM) the close
 * timeout plus the SIGTERM grace on every close. A caller-supplied profile
 * (`userDataDir` undefined) gets `browser.close()` first, force-killing the
 * tree when that hangs.
 */
export async function closeLaunchedBrowser({
	browser,
	userDataDir,
}: Pick<LaunchHeadlessResult, "browser" | "userDataDir">): Promise<void> {
	const pid = browser.process()?.pid;
	if (userDataDir !== undefined) {
		if (pid !== undefined) await killTreeOnce(pid).catch(() => undefined);
		await removeUserDataDir(userDataDir);
		return;
	}
	try {
		await withTimeout(browser.close(), HEADLESS_CLOSE_TIMEOUT_MS, "Timed out closing headless browser");
	} catch (err) {
		logger.debug("Failed to close headless browser; force-killing", { error: toError(err).message });
		if (pid !== undefined) await gracefulKillTreeOnce(pid).catch(() => undefined);
	}
}

/**
 * The browser WebSocket endpoint Chromium publishes in `DevToolsActivePort` (port,
 * then browser target path) once its `--remote-debugging-port=0` server listens.
 * Every launch publishes a new browser target path, so `stale`, the file found
 * before the launch, is never this browser's.
 */
async function activePortEndpoint(file: BunFile, stale: string | undefined): Promise<string> {
	const deadline = Date.now() + DEVTOOLS_ACTIVE_PORT_TIMEOUT_MS;
	for (;;) {
		const published = await readActivePort(file);
		if (published !== undefined && published !== stale) {
			const [port, browserPath] = published.split("\n");
			if (port && browserPath) return `ws://127.0.0.1:${port}${browserPath}`;
		}
		if (Date.now() >= deadline) throw new Error(`Chromium did not publish its DevTools port in ${file.name}`);
		await Bun.sleep(50);
	}
}

async function readActivePort(file: BunFile): Promise<string | undefined> {
	try {
		return await file.text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/**
 * Pin automation-safe preferences in a Chromium profile OMP owns. Password leak
 * detection answers a password form submit with a tab-modal "Change your
 * password" dialog; while it is open Chromium drops `Input.dispatchMouseEvent`
 * input for the tab, and a hidden browser offers no way to close it. A page's
 * `window.print()` opens Chrome's print preview, which holds the page's script
 * until someone closes it, so input, navigation and most evaluations stall;
 * with printing off, `print()` returns at once and `Page.printToPDF` still works.
 * Chromium reads `Preferences` only at startup and rewrites it from memory, so
 * call this before a Chromium process starts on the profile. Best-effort: the
 * preferences only suppress dialogs, so a failure is logged and never blocks the launch,
 * except with `downloadDirectory`, where page downloads would otherwise land in the user's
 * own download folder.
 */
export async function seedOwnedProfilePreferences(userDataDir: string, downloadDirectory?: string): Promise<void> {
	try {
		await writeOwnedProfilePreferences(path.join(userDataDir, "Default", "Preferences"), downloadDirectory);
	} catch (error) {
		if (downloadDirectory) throw error;
		logger.warn("Could not seed browser profile preferences", {
			userDataDir,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

async function writeOwnedProfilePreferences(file: string, downloadDirectory: string | undefined): Promise<void> {
	let prefs: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(await fs.promises.readFile(file, "utf8"));
		if (isRecord(parsed)) prefs = parsed;
	} catch (error) {
		// Fresh profiles have no file yet; Chromium discards an unparseable one on startup anyway.
		if (!isEnoent(error) && !(error instanceof SyntaxError)) throw error;
	}
	const profile = isRecord(prefs.profile) ? prefs.profile : {};
	const printing = isRecord(prefs.printing) ? prefs.printing : {};
	const download = isRecord(prefs.download) ? prefs.download : {};
	if (
		profile.password_manager_leak_detection === false &&
		printing.enabled === false &&
		(!downloadDirectory || download.default_directory === downloadDirectory)
	) {
		return;
	}
	profile.password_manager_leak_detection = false;
	printing.enabled = false;
	prefs.profile = profile;
	prefs.printing = printing;
	if (downloadDirectory) {
		download.default_directory = downloadDirectory;
		download.prompt_for_download = false;
		prefs.download = download;
	}
	const staged = `${file}.omp-${process.pid}`;
	try {
		await Bun.write(staged, JSON.stringify(prefs));
		await fs.promises.rename(staged, file);
	} catch (error) {
		await fs.promises.rm(staged, { force: true });
		throw error;
	}
}

/**
 * Discard Chromium's session-restore state in a persistent profile OMP owns.
 * When the first window of a new Chromium process opens, it reopens every page
 * recorded in `Default/Sessions`, however the previous process exited. On the
 * project-shared browser that resurrects whatever was open when its
 * predecessor stopped or was killed, and no omp process owns those pages:
 * target ownership dies with the browser instance, so neither idle-close nor
 * the orphan reaper ever closes them. Call this before a Chromium process
 * starts on the profile. Best-effort: a failure is logged and never blocks the
 * launch.
 */
export async function discardOwnedProfileSessions(userDataDir: string): Promise<void> {
	try {
		await removeWithRetries(path.join(userDataDir, "Default", "Sessions"));
	} catch (error) {
		logger.warn("Could not discard browser profile session state", {
			userDataDir,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Fully resolved executable and argv for a daemon-spawned shared Chromium. */
export interface SharedBrowserLaunchSpec {
	executablePath: string;
	args: string[];
}

/**
 * Resolve the executable and complete argv for a shared Chromium the daemon's
 * browser unit spawns directly (no puppeteer inside the daemon). Mirrors
 * `launchHeadlessBrowser` flag assembly — puppeteer's default args minus the
 * stealth-suppressed set — suppresses Puppeteer's unowned startup window, and
 * exposes CDP on an ephemeral port. Returns null when no executable resolves;
 * callers fall back to a process-local launch.
 */
export async function resolveSharedBrowserLaunchSpec(opts: {
	headless: boolean;
	userDataDir: string;
	viewport?: { width: number; height: number };
}): Promise<SharedBrowserLaunchSpec | null> {
	const executablePath = await ensureChromiumExecutable();
	if (!executablePath) return null;
	const puppeteer = await loadPuppeteer();
	const vp = opts.viewport ?? DEFAULT_VIEWPORT;
	const ignored = new Set(stealthIgnoreDefaultArgs(executablePath));
	const defaults = await puppeteer.defaultArgs({
		headless: opts.headless,
		args: [...buildHeadlessLaunchArgs(vp, { headless: opts.headless }), ...(await userAgentArgs(executablePath))],
		userDataDir: opts.userDataDir,
	});
	return {
		executablePath,
		args: [
			...defaults.filter(arg => !ignored.has(arg)),
			...keptProfileCacheArgs(),
			"--no-startup-window",
			"--remote-debugging-port=0",
		],
	};
}

/** Cancels the exit cleanup of each temporary profile this process has not removed yet, by path. */
const profileExitCleanups = new Map<string, () => void>();

/**
 * Create a temporary Chromium profile directory. {@link removeUserDataDir} removes
 * it once its browser is closed; a process that exits before then removes it on
 * the way out, killing the browser `running` returns.
 */
export async function createOwnedProfile(prefix: string, running: () => Browser | undefined): Promise<string> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
	const removeAtExit = (): void => {
		try {
			// An exit handler cannot wait for Chromium to close, and a running one writes its profile back. One that
			// already exited is left alone: the OS may have given its pid to another process.
			const child = running()?.process();
			if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
				Process.fromPid(child.pid)?.killTree();
			}
			removeSyncWithRetries(dir);
		} catch (error) {
			warnProfileLeft(dir, error);
		}
	};
	profileExitCleanups.set(dir, postmortem.register("browser-profile", removeAtExit, { exitOnly: true }));
	return dir;
}

/**
 * Remove an OMP-owned headless Chromium profile directory, tolerating the brief
 * window on Windows in which Chromium (or an orphaned browser subprocess) still
 * holds the profile lock. The shared temp remover centralizes retry handling
 * for EBUSY/EPERM/ENOTEMPTY; if the directory is still busy afterwards we warn
 * and leave it for the exit cleanup rather than throwing — a shutdown cleanup
 * failure must never crash the process (issue #7058).
 */
export async function removeUserDataDir(dir: string): Promise<void> {
	try {
		await removeWithRetries(dir);
		profileExitCleanups.get(dir)?.();
		profileExitCleanups.delete(dir);
	} catch (error) {
		warnProfileLeft(dir, error);
	}
}

function warnProfileLeft(dir: string, error: unknown): void {
	logger.warn("Left Chromium profile directory in place after cleanup failure", {
		dir,
		error: error instanceof Error ? error.message : String(error),
	});
}

export async function applyViewport(page: Page, viewport?: Viewport): Promise<void> {
	const applied = viewport
		? {
				width: viewport.width,
				height: viewport.height,
				deviceScaleFactor: viewport.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
				isMobile: viewport.isMobile,
				hasTouch: viewport.hasTouch,
			}
		: DEFAULT_VIEWPORT;
	await page.setViewport(applied);
}

/**
 * The emulated viewport, else the window's own: connected and visible browsers emulate none, and an
 * emulated scale of 0 keeps the window's own device scale.
 */
export async function readPageViewport(
	page: Page,
	signal?: AbortSignal,
): Promise<{ width: number; height: number; deviceScaleFactor?: number }> {
	const emulated = page.viewport();
	if (emulated && emulated.deviceScaleFactor !== 0) return emulated;
	return await untilAborted(signal, () =>
		page.evaluate(() => {
			const win = globalThis as unknown as { innerWidth: number; innerHeight: number; devicePixelRatio: number };
			return { width: win.innerWidth, height: win.innerHeight, deviceScaleFactor: win.devicePixelRatio };
		}),
	);
}

// =====================================================================
// Stealth patches
// =====================================================================

interface PuppeteerCdpClient {
	send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}

export interface UserAgentOverride {
	userAgent: string;
	platform: string;
	acceptLanguage: string;
	userAgentMetadata: {
		brands: Array<{ brand: string; version: string }>;
		fullVersion: string;
		fullVersionList: Array<{ brand: string; version: string }>;
		platform: string;
		platformVersion: string;
		architecture: string;
		bitness: string;
		model: string;
		mobile: boolean;
	};
}

function resolvePageClient(page: Page): PuppeteerCdpClient | null {
	const pageWithClient = page as Page & {
		_client?: (() => PuppeteerCdpClient) | PuppeteerCdpClient;
	};
	if (!pageWithClient._client) return null;
	return typeof pageWithClient._client === "function" ? pageWithClient._client() : pageWithClient._client;
}

async function resolveMacOsProductVersion(): Promise<string> {
	if (os.platform() !== "darwin") return "";
	try {
		const plist = await Bun.file("/System/Library/CoreServices/SystemVersion.plist").text();
		return plist.match(/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? "";
	} catch {
		return "";
	}
}

function resolveHostArchitecture(): string {
	if (os.arch() === "arm64") return "arm";
	if (os.arch().includes("64")) return "x86";
	return "";
}

function resolveHostBitness(): string {
	return os.arch().includes("64") ? "64" : "";
}

async function resolveUserAgentOverride(page: Page): Promise<UserAgentOverride> {
	const rawUserAgent = await page.browser().userAgent();
	let userAgent = rawUserAgent.replace("HeadlessChrome/", "Chrome/");
	const spoofsWindows = userAgent.includes("Linux") && !userAgent.includes("Android");
	if (spoofsWindows) userAgent = userAgent.replace(/\(([^)]+)\)/, "(Windows NT 10.0; Win64; x64)");

	const uaVersionMatch = userAgent.match(/Chrome\/([\d|.]+)/);
	const browserVersionMatch = (await page.browser().version()).match(/\/([\d|.]+)/);
	const legacyVersion = uaVersionMatch?.[1] ?? browserVersionMatch?.[1] ?? "0";
	const fullVersion = browserVersionMatch?.[1] ?? legacyVersion;
	const majorVersion = Number.parseInt(legacyVersion.split(".")[0] ?? "0", 10) || 0;
	const isAndroid = userAgent.includes("Android");
	const isMac = userAgent.includes("Mac OS X");
	const isWindows = userAgent.includes("Windows");
	const platform = isMac ? "MacIntel" : isAndroid ? "Android" : userAgent.includes("Linux") ? "Linux" : "Win32";
	const platformFull = isMac ? "macOS" : isAndroid ? "Android" : userAgent.includes("Linux") ? "Linux" : "Windows";
	// A spoofed Windows reports what Chrome on an x64 Windows 11 (24H2) does, not the host's arm
	// architecture or the UA token's `10.0`: UA-CH platform versions are always `x.y.z`.
	const platformVersion = isMac
		? await resolveMacOsProductVersion()
		: userAgent.includes("Android ")
			? (userAgent.match(/Android ([^;]+)/)?.[1] ?? "")
			: spoofsWindows
				? "19.0.0"
				: isWindows
					? (userAgent.match(/Windows NT ([\d.]+)/)?.[1] ?? "")
					: "";
	const architecture = isAndroid ? "" : spoofsWindows ? "x86" : resolveHostArchitecture();
	const bitness = isAndroid ? "" : spoofsWindows ? "64" : resolveHostBitness();
	const model = isAndroid ? (userAgent.match(/Android.*?;\s([^)]+)/)?.[1] ?? "") : "";

	const brandOrders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0],
	];
	const order = brandOrders[majorVersion % brandOrders.length] ?? brandOrders[0]!;
	const escapedChars = [" ", " ", ";"];
	const greaseyBrand = `${escapedChars[order[0]!]}Not${escapedChars[order[1]!]}A${escapedChars[order[2]!]}Brand`;
	const brands: { brand: string; version: string }[] = [];
	brands[order[0]!] = { brand: greaseyBrand, version: "99" };
	brands[order[1]!] = { brand: "Chromium", version: String(majorVersion) };
	brands[order[2]!] = { brand: "Google Chrome", version: String(majorVersion) };
	const fullVersionList = brands.map(({ brand }) => ({
		brand,
		version: brand === greaseyBrand ? "99.0.0.0" : fullVersion,
	}));

	return {
		userAgent,
		platform,
		acceptLanguage: STEALTH_ACCEPT_LANGUAGE,
		userAgentMetadata: {
			brands,
			fullVersion,
			fullVersionList,
			platform: platformFull,
			platformVersion,
			architecture,
			bitness,
			model,
			mobile: isAndroid,
		},
	};
}

function wrapSession(session: CDPSession): PuppeteerCdpClient {
	return {
		send: async (method, params) => session.send(method as never, params as never),
	};
}

/**
 * Pin the ICU locale (`Intl`, `toLocaleString`) of the renderer behind `session` to `locale`, and
 * of every out-of-process frame that attaches under it, which the page's override does not reach.
 * Chromium no longer derives it from `--lang` on every host, and the user-agent override's accept
 * language never touches it.
 */
async function pinLocale(session: CDPSession, locale: string): Promise<void> {
	session.on("Target.attachedToTarget", event => {
		if (event.targetInfo.type !== "iframe") return;
		const frame = session.connection()?.session(event.sessionId);
		// Sent before Puppeteer resumes the paused frame, so its first script already sees the locale.
		if (frame) void pinLocale(frame, locale);
	});
	try {
		await session.send("Emulation.setLocaleOverride", { locale });
	} catch (error) {
		// Chromium allows one locale override per renderer process: a session that already pinned
		// this renderer (another tab's, say) keeps it, which leaves the same locale in effect.
		logger.debug("Failed to apply locale override", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

async function sendUserAgentOverride(client: PuppeteerCdpClient, override: UserAgentOverride): Promise<void> {
	// This command redirects to Emulation in CDP; it does not require subscribing to Network events.
	try {
		await client.send("Network.setUserAgentOverride", override as unknown as Record<string, unknown>);
		return;
	} catch (error) {
		logger.debug("Failed to apply Network user agent override", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	try {
		await client.send("Emulation.setUserAgentOverride", override as unknown as Record<string, unknown>);
	} catch (error) {
		logger.debug("Failed to apply Emulation user agent override", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Configure UA override on the browser + auto-attach to new targets. */
async function configureUserAgentTargets(
	browser: Browser,
	state: { browserSession: CDPSession | null; override: UserAgentOverride; stealthSource?: string },
	targetTimeoutMs = USER_AGENT_TARGET_TIMEOUT_MS,
): Promise<void> {
	if (!state.browserSession) {
		state.browserSession = await browser.target().createCDPSession();
		// New targets hold before their first script until resumed, so a worker never reads the
		// headless user agent before its override lands.
		await state.browserSession.send("Target.setAutoAttach", {
			autoAttach: true,
			waitForDebuggerOnStart: true,
			flatten: true,
		});
		state.browserSession.on(
			"Target.attachedToTarget",
			async (event: { sessionId: string; targetInfo?: { type?: string }; waitingForDebugger?: boolean }) => {
				const session = state.browserSession?.connection()?.session(event.sessionId);
				if (!session) return;
				try {
					// A cross-origin frame is its own target: `Page.addScriptToEvaluateOnNewDocument`
					// on the page never reaches it, so replay the bootstrap on the paused frame.
					if (event.targetInfo?.type === "iframe" && state.stealthSource) {
						await session
							.send("Page.addScriptToEvaluateOnNewDocument", { source: state.stealthSource })
							.catch(() => undefined);
					}
					if (targetInfoSupportsUserAgentOverride(event.targetInfo)) {
						await withSoftTimeout(
							sendUserAgentOverride(wrapSession(session), state.override),
							targetTimeoutMs,
							"new target user-agent override",
						);
					}
				} finally {
					if (event.waitingForDebugger)
						await session.send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
				}
			},
		);
	}

	if (state.stealthSource) {
		for (const target of browser.targets()) {
			if ((target.type() as string) !== "iframe") continue;
			const session = await target.createCDPSession().catch(() => undefined);
			if (!session) continue;
			await session
				.send("Page.addScriptToEvaluateOnNewDocument", { source: state.stealthSource })
				.catch(() => undefined);
			await session.detach().catch(() => undefined);
		}
	}
	const targets = browser.targets().filter(targetSupportsUserAgentOverride);
	await Promise.all(
		targets.map(async target => {
			await withSoftTimeout(
				applyTargetUserAgentOverride(target, state.override),
				targetTimeoutMs,
				"target user-agent override",
			);
		}),
	);
}

function targetSupportsUserAgentOverride(target: Target): boolean {
	return targetInfoSupportsUserAgentOverride({ type: target.type() });
}

function targetInfoSupportsUserAgentOverride(targetInfo: { type?: string } | undefined): boolean {
	return Boolean(targetInfo?.type && USER_AGENT_TARGET_TYPES.has(targetInfo.type));
}

async function applyTargetUserAgentOverride(target: Target, override: UserAgentOverride): Promise<void> {
	const session = await target.createCDPSession();
	try {
		await sendUserAgentOverride(wrapSession(session), override);
	} finally {
		await session.detach().catch(() => undefined);
	}
}

async function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T | undefined> {
	let timeout: NodeJS.Timeout | undefined;
	const timeoutPromise = new Promise<undefined>(resolve => {
		timeout = setTimeout(() => {
			logger.debug(`Timed out applying ${label}`);
			resolve(undefined);
		}, timeoutMs);
	});
	try {
		return await Promise.race([
			promise.catch(error => {
				logger.debug(`Failed to apply ${label}`, { error: error instanceof Error ? error.message : String(error) });
				return undefined;
			}),
			timeoutPromise,
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

/** Every patch, by the tell it corrects; tests exercise them one at a time. */
export const STEALTH_SCRIPTS = {
	tampering: stealthTamperingScript,
	activity: stealthActivityScript,
	hairline: stealthHairlineScript,
	botd: stealthBotdScript,
	iframe: stealthIframeScript,
	webgl: stealthWebglScript,
	screen: stealthScreenScript,
	fonts: stealthFontsScript,
	audio: stealthAudioScript,
	locale: stealthLocaleScript,
	plugins: stealthPluginsScript,
	hardware: stealthHardwareScript,
	codecs: stealthCodecsScript,
	worker: stealthWorkerScript,
} as const;

const STEALTH_PATCH_SCRIPTS = [
	stealthTamperingScript,
	stealthActivityScript,
	stealthHairlineScript,
	stealthBotdScript,
	stealthIframeScript,
	stealthWebglScript,
	stealthScreenScript,
	stealthFontsScript,
	stealthAudioScript,
	stealthLocaleScript,
	stealthPluginsScript,
	stealthHardwareScript,
	stealthCodecsScript,
	stealthWorkerScript,
];

/**
 * Page bootstrap carrying the stealth patches: pristine natives from a throwaway iframe, the
 * patches, then a `Function.prototype.toString` proxy over whatever they replaced.
 *
 * Nothing is patched unless it has to be, so the mask itself exists only when a patch ran: on a
 * browser whose native values already look right, `Function.prototype.toString` stays native and
 * no patched-native tell remains.
 */
function buildStealthInjectionScript(scripts: readonly string[] = STEALTH_PATCH_SCRIPTS): string {
	const patches = scripts.filter(script => script !== stealthTamperingScript);
	const joint = patches
		.map(
			script => `
		try {
			${script};
		} catch (e) {}
	`,
		)
		.join(";\n");

	return `(() => {
				const Page_Function_toString = Function.prototype.toString;
				const Page_FunctionToStringDescriptor = Object.getOwnPropertyDescriptor(Function.prototype, "toString");
				const Page_Proxy = Proxy;
				const Page_registryKey = Symbol.for("omp.stealth.registry");
				const Page_WeakMap = WeakMap;
				const Page_WeakMap_get = Page_WeakMap.prototype.get;
				const Page_WeakMap_set = Page_WeakMap.prototype.set;
				// Native function cache - captured before any tampering.
				// A same-origin iframe yields natives uncontaminated by page-level
				// tampering, but at document-start (when this preload runs) there is
				// no documentElement to attach it to. In that case the page itself
				// hasn't executed yet, so window's own natives are still pristine —
				// fall back to window instead of bailing, otherwise none of the
				// fingerprint patches below would ever run.
				let iframe = null;
				const container = document.head ?? document.documentElement;
				if (container) {
					iframe = document.createElement("iframe");
					iframe.style.display = "none";
					container.appendChild(iframe);
					if (!iframe.contentWindow) iframe = null;
				}
				try {
					const nativeWindow = iframe ? iframe.contentWindow : window;

					// Cache pristine native functions
					const Function_toString = nativeWindow.Function.prototype.toString;
					const Object_getOwnPropertyDescriptor = nativeWindow.Object.getOwnPropertyDescriptor;
					const Object_getOwnPropertyDescriptors = nativeWindow.Object.getOwnPropertyDescriptors;
					const Object_getPrototypeOf = nativeWindow.Object.getPrototypeOf;
					const Object_defineProperty = nativeWindow.Object.defineProperty;
					const Object_getOwnPropertyDescriptorOriginal = nativeWindow.Object.getOwnPropertyDescriptor;
					const Object_create = nativeWindow.Object.create;
					const Object_keys = nativeWindow.Object.keys;
					const Object_getOwnPropertyNames = nativeWindow.Object.getOwnPropertyNames;
					const Object_entries = nativeWindow.Object.entries;
					const Object_setPrototypeOf = nativeWindow.Object.setPrototypeOf;
					const Object_assign = nativeWindow.Object.assign;
					const Window_setTimeout = nativeWindow.setTimeout;
					const Math_random = nativeWindow.Math.random;
					const Math_floor = nativeWindow.Math.floor;
					const Math_max = nativeWindow.Math.max;
					const Math_min = nativeWindow.Math.min;
					const Window_Event = nativeWindow.Event;
					const Promise_resolve = nativeWindow.Promise.resolve.bind(nativeWindow.Promise);
					const Window_Blob = nativeWindow.Blob;
					const Window_Proxy = nativeWindow.Proxy;
					const Reflect_get = nativeWindow.Reflect.get;
					const Reflect_set = nativeWindow.Reflect.set;
					const Reflect_apply = nativeWindow.Reflect.apply;
					const Reflect_construct = nativeWindow.Reflect.construct;
					const Reflect_defineProperty = nativeWindow.Reflect.defineProperty;
					const Reflect_deleteProperty = nativeWindow.Reflect.deleteProperty;
					const Reflect_getOwnPropertyDescriptor = nativeWindow.Reflect.getOwnPropertyDescriptor;
					const Reflect_getPrototypeOf = nativeWindow.Reflect.getPrototypeOf;
					const Reflect_has = nativeWindow.Reflect.has;
					const Reflect_isExtensible = nativeWindow.Reflect.isExtensible;
					const Reflect_ownKeys = nativeWindow.Reflect.ownKeys;
					const Reflect_preventExtensions = nativeWindow.Reflect.preventExtensions;
					const Reflect_setPrototypeOf = nativeWindow.Reflect.setPrototypeOf;
					const Intl_DateTimeFormat = nativeWindow.Intl.DateTimeFormat;
					const Date_constructor = nativeWindow.Date;

					// Same-origin frames get this bootstrap too, so a detector's throwaway iframe is a
					// patched realm, not a pristine one: share one source registry between them and a
					// parent-registered function keeps its native name there instead of leaking its body.
					const nativeFunctionSources = (() => {
						try {
							const top = window.top;
							if (!top) return new Page_WeakMap();
							const shared = top[Page_registryKey];
							if (shared) return shared;
							const created = new Page_WeakMap();
							Object_defineProperty(top, Page_registryKey, { value: created, configurable: true });
							return created;
						} catch (e) {
							return new Page_WeakMap();
						}
					})();
					let patchedNatives = 0;
					const makeNativeString = (name) => "function " + (name || "") + "() { [native code] }";
					const registerNativeSource = (fn, source) => {
						if (typeof fn === "function") {
							Reflect_apply(Page_WeakMap_set, nativeFunctionSources, [fn, source]);
							patchedNatives += 1;
						}
						return fn;
					};
					const patchToString = (fn, name) => registerNativeSource(fn, makeNativeString(name));
					${joint}

					// A tell only exists once something was replaced: until then leave toString alone.
					if (patchedNatives > 0) {
						try {
							${stealthTamperingScript};
						} catch (e) {}
						const functionToStringProxy = new Page_Proxy(Page_Function_toString, {
							apply(target, thisArg, args) {
								const source = Reflect_apply(Page_WeakMap_get, nativeFunctionSources, [thisArg]);
								if (source) return source;
								return Reflect_apply(target, thisArg, args || []);
							},
							get(target, key, receiver) {
								return Reflect_get(target, key, receiver);
							},
						});
						registerNativeSource(functionToStringProxy, makeNativeString("toString"));
						Object_defineProperty(Function.prototype, "toString", {
							...(Page_FunctionToStringDescriptor || {
								writable: true,
								configurable: true,
								enumerable: false,
							}),
							value: functionToStringProxy,
						});
					}
				} finally {
					if (iframe && iframe.parentNode) iframe.parentNode.removeChild(iframe);
				}})();`;
}

/** Builds the bootstrap for a chosen set of patches, for regression tests. */
export function buildStealthInjectionScriptForTest(scripts: readonly string[] = STEALTH_PATCH_SCRIPTS): string {
	return buildStealthInjectionScript(scripts);
}

/** Values the patches correct, read from the live browser before the tab's first navigation. */
const STEALTH_PROBE = `(() => {
	const gl = document.createElement("canvas").getContext("webgl");
	const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
	const hairline = document.createElement("div");
	hairline.style.border = ".5px solid transparent";
	document.documentElement?.append(hairline);
	const hairlineHeight = hairline.offsetHeight;
	hairline.remove();
	const video = document.createElement("video");
	return {
		webgl: info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "",
		plugins: navigator.plugins?.length ?? 0,
		cores: navigator.hardwareConcurrency,
		language: navigator.languages?.[0] ?? navigator.language,
		locale: Intl.DateTimeFormat().resolvedOptions().locale,
		h264: video.canPlayType('video/mp4; codecs="avc1.42E01E"'),
		webdriver: navigator.webdriver,
		focused: document.hasFocus(),
		hairlineHeight,
		outerWidth: window.outerWidth,
		outerHeight: window.outerHeight,
		innerWidth: window.innerWidth,
		innerHeight: window.innerHeight,
		screenWidth: window.screen?.width ?? 0,
		screenHeight: window.screen?.height ?? 0,
	};
})()`;

interface StealthProbe {
	webgl: string;
	plugins: number;
	cores: number;
	language: string;
	/** `Intl`'s default locale: the host's, whatever `navigator.languages` claims. */
	locale: string;
	h264: string;
	webdriver: boolean;
	focused: boolean;
	hairlineHeight: number;
	outerWidth: number;
	outerHeight: number;
	innerWidth: number;
	innerHeight: number;
	screenWidth: number;
	screenHeight: number;
}

/** Whether the real WebGL renderer would give the browser away: software, or a GPU the claim cannot have. */
function webglBetrays(renderer: string, platform: string): boolean {
	if (!renderer) return false;
	if (/swiftshader|llvmpipe|lavapipe|software|mesa offscreen/.test(renderer)) return true;
	if (platform === "Win32") return /apple|mesa|opengl engine/.test(renderer);
	if (platform === "MacIntel") return /direct3d|d3d|mesa/.test(renderer);
	return /direct3d|d3d|apple/.test(renderer);
}

/**
 * The patches a page needs, chosen from what the browser actually reports. A native value that
 * already looks right gets no patch, which is what keeps a patched native (and the `toString` mask
 * that hides it) from becoming a tell of its own.
 */
function stealthScriptsFor(probe: StealthProbe, platform: string): readonly string[] {
	const scripts: string[] = [];
	if (webglBetrays(probe.webgl.toLowerCase(), platform)) scripts.push(stealthWebglScript);
	if (probe.plugins === 0) scripts.push(stealthPluginsScript);
	// A single-core report is the usual headless tell; the worker needs the same answer.
	if (probe.cores > 0 && probe.cores < 4) scripts.push(stealthHardwareScript, stealthWorkerScript);
	if (probe.language !== STEALTH_LOCALE) scripts.push(stealthLocaleScript, stealthWorkerScript);
	if (!probe.h264) scripts.push(stealthCodecsScript);
	if (
		probe.outerHeight <= probe.innerHeight ||
		probe.outerWidth < probe.innerWidth ||
		probe.screenWidth < probe.outerWidth ||
		probe.screenHeight < probe.outerHeight
	) {
		scripts.push(stealthScreenScript);
	}
	// `--disable-blink-features=AutomationControlled` already reports `webdriver: false`; the botd
	// patch only adds a fabricated `chrome.runtime` plus permission shims, which its audit found
	// more telling than native APIs. It stays available for tests but is not selected.
	// if (probe.webdriver !== false) scripts.push(stealthBotdScript);
	if (probe.hairlineHeight === 0) scripts.push(stealthHairlineScript);
	if (!probe.focused) scripts.push(stealthActivityScript);
	return [...new Set(scripts)];
}

/** Per-browser stealth state {@link applyStealthPatches} fills in on first use and reuses after. */
export interface StealthState {
	browserSession: CDPSession | null;
	override: UserAgentOverride | null;
	/** Patches this page needs, chosen once from {@link STEALTH_PROBE}. */
	stealthScripts?: readonly string[];
	/** Bootstrap replayed into cross-origin (out-of-process) frames, which page-level injection misses. */
	stealthSource?: string;
	/**
	 * Locale pinned through `Emulation.setLocaleOverride` so `Intl` agrees with the claimed
	 * languages; `null` when the browser's own `Intl` locale already does. A tab's emulation
	 * controller restores it when `tab.emulate({ locale: null })` clears a custom locale.
	 */
	locale?: string | null;
}

/** Apply stealth patches + UA override to a headless page. Idempotent within a tab. */
export async function applyStealthPatches(browser: Browser, page: Page, state: StealthState): Promise<void> {
	if (!state.override) {
		state.override = await resolveUserAgentOverride(page);
	}
	// UA/language overrides are session-scoped; detached target sessions do not
	// replace the primary client override, and setUserAgent has no language option.
	const client = resolvePageClient(page);
	if (client) {
		await sendUserAgentOverride(client, state.override);
	}
	if (!state.stealthScripts || state.locale === undefined) {
		const probe = await probeStealth(page);
		state.stealthScripts ??= stealthScriptsFor(probe, state.override.platform);
		// The host's ICU locale leaks through `Intl` beside the claimed `navigator.languages`.
		state.locale ??= probe.locale && probe.locale !== STEALTH_LOCALE ? STEALTH_LOCALE : null;
	}
	// Through the page's own client, which `tab.emulate({ locale })` uses too: Chromium refuses a
	// second session's locale override in the same renderer, but lets the owner replace it.
	if (state.locale) await pinLocale(page.mainFrame().client, state.locale);
	const scripts = state.stealthScripts;
	state.stealthSource = scripts.length > 0 ? buildStealthInjectionScript(scripts) : undefined;
	const targetState = {
		browserSession: state.browserSession,
		override: state.override,
		stealthSource: state.stealthSource,
	};
	await configureUserAgentTargets(browser, targetState);
	state.browserSession = targetState.browserSession;
	// No patch needed means no bootstrap at all: every native the page can inspect stays native.
	if (state.stealthScripts.length > 0) {
		await page.evaluateOnNewDocument(buildStealthInjectionScript(state.stealthScripts));
	}
}

async function probeStealth(page: Page): Promise<StealthProbe> {
	const probed = await page.evaluate(STEALTH_PROBE).catch(() => undefined);
	return { ...(probed as StealthProbe) };
}

/** Exposes executable candidates for detection tests. */
export function systemChromiumCandidatesForTest(
	platform: NodeJS.Platform = process.platform,
	home?: string,
	which?: (name: string) => string | null | undefined,
): string[] {
	return systemChromiumCandidates(platform, home, which);
}

export async function chromiumExecutableProbeForTest(executablePath: string): Promise<boolean> {
	return isChromiumExecutable(executablePath);
}
