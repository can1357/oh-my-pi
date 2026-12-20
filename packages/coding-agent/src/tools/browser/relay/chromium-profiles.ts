/**
 * Chromium browsers on this machine and their profiles, read from their user data directories without touching them:
 * where omp registers its native messaging host, and whether a profile already loads an omp install folder.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { chromiumExit, chromiumProcesses } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { RelayBrowserId, RelayBrowserPreference } from "../settings";

/** A supported Chromium browser; directories are `/`-separated and relative to each platform's base. */
interface BrowserDefinition {
	/** The `browser.relayBrowser` value that selects it. */
	id: RelayBrowserId;
	name: string;
	darwin: string;
	/** Linux user data directory under `$XDG_CONFIG_HOME`, and the launcher on `PATH` unless {@link linuxCommands} names it. */
	linux: string;
	/** Linux launchers on `PATH`, tried in order, when packages name them apart from {@link linux}. */
	linuxCommands?: readonly string[];
	/**
	 * Windows install directory under Program Files, or `%LOCALAPPDATA%` for per-user installs; its user data is
	 * `<win>/User Data` under `%LOCALAPPDATA%`.
	 */
	win: string;
	/** Windows executable name in `<win>/Application`. */
	winExe: string;
	/**
	 * Linux binary name, the image the browser's own processes run. The command in {@link linux} is
	 * usually a launcher: `/usr/bin/google-chrome-stable` is a symlink to a wrapper script beside
	 * `/opt/google/chrome/chrome`.
	 */
	linuxExe: string;
	/** macOS bundle name and id. */
	app: string;
	bundleId: string;
	/** macOS OSCrypt keychain entry. */
	keychain: string;
}

function googleChrome(
	id: RelayBrowserId,
	channel: string,
	linux: string,
	bundle: string,
	winDir = `Chrome${channel}`,
): BrowserDefinition {
	return {
		id,
		name: `Google Chrome${channel}`,
		darwin: `Google/Chrome${channel}`,
		linux,
		win: `Google/${winDir}`,
		winExe: "chrome.exe",
		linuxExe: "chrome",
		app: `Google Chrome${channel}.app`,
		bundleId: `com.google.Chrome${bundle}`,
		keychain: "Chrome Safe Storage",
	};
}

const BROWSERS: readonly BrowserDefinition[] = [
	googleChrome("chrome", "", "google-chrome", ""),
	googleChrome("chrome-beta", " Beta", "google-chrome-beta", ".beta"),
	googleChrome("chrome-dev", " Dev", "google-chrome-unstable", ".dev"),
	googleChrome("chrome-canary", " Canary", "google-chrome-canary", ".canary", "Chrome SxS"),
	{
		id: "chromium",
		name: "Chromium",
		darwin: "Chromium",
		linux: "chromium",
		win: "Chromium",
		winExe: "chrome.exe",
		linuxExe: "chromium",
		app: "Chromium.app",
		bundleId: "org.chromium.Chromium",
		keychain: "Chromium Safe Storage",
	},
	{
		id: "brave",
		name: "Brave",
		darwin: "BraveSoftware/Brave-Browser",
		linux: "BraveSoftware/Brave-Browser",
		// Brave's deb and rpm packages install `brave-browser`; Arch and others, `brave`.
		linuxCommands: ["brave-browser", "brave"],
		win: "BraveSoftware/Brave-Browser",
		winExe: "brave.exe",
		linuxExe: "brave",
		app: "Brave Browser.app",
		bundleId: "com.brave.Browser",
		keychain: "Brave Safe Storage",
	},
	{
		id: "helium",
		name: "Helium",
		darwin: "net.imput.helium",
		linux: "net.imput.helium",
		// Helium's own packages install `helium`; the AUR package, `helium-browser`.
		linuxCommands: ["helium", "helium-browser"],
		win: "imput/Helium",
		winExe: "chrome.exe",
		linuxExe: "helium",
		app: "Helium.app",
		bundleId: "net.imput.helium",
		keychain: "Helium Storage Key",
	},
];

/** Where to look for browser user data; each defaults to this user's. */
export interface ChromiumLocations {
	platform?: NodeJS.Platform;
	home?: string;
	/** Linux `$XDG_CONFIG_HOME`. */
	configHome?: string;
	/** Windows `%LOCALAPPDATA%`. */
	localAppData?: string;
}

/** A browser's user data directory: profiles, `Local State`, and on macOS and Linux `NativeMessagingHosts`. */
export interface ChromiumUserData {
	browser: string;
	dir: string;
}

function userDataDirs(options: ChromiumLocations): { definition: BrowserDefinition; dir: string }[] {
	const platform = options.platform ?? process.platform;
	const home = options.home ?? os.homedir();
	// The environment only applies to this user's home, not an explicit one.
	const fromEnv = (name: string) => (options.home === undefined ? process.env[name] : undefined);
	let base: string;
	if (platform === "darwin") base = path.join(home, "Library", "Application Support");
	else if (platform === "linux")
		base = options.configHome ?? (fromEnv("XDG_CONFIG_HOME") || path.join(home, ".config"));
	else if (platform === "win32")
		base = options.localAppData ?? (fromEnv("LOCALAPPDATA") || path.join(home, "AppData", "Local"));
	else return [];
	return BROWSERS.map(definition => {
		const relative = platform === "win32" ? `${definition.win}/User Data` : definition[platform];
		return { definition, dir: path.join(base, ...relative.split("/")) };
	});
}

/** The user data directory of every supported browser on this platform, whether or not it is installed. */
export function chromiumUserDataDirs(options: ChromiumLocations = {}): ChromiumUserData[] {
	return userDataDirs(options).map(({ definition, dir }) => ({ browser: definition.name, dir }));
}

/** One browser profile and whether it has a given unpacked extension. */
export interface ChromiumProfileInstall {
	browser: string;
	/** The profile's display name. */
	profile: string;
	/** The profile has the extension loaded unpacked, switched on or off. */
	loaded: boolean;
	/** Loaded and switched on. */
	enabled: boolean;
	/** chrome://extensions has Developer mode on, which Load unpacked needs. */
	developerMode: boolean;
}

/** Chrome's `ManifestLocation::kUnpacked`, the location Load unpacked records. */
const UNPACKED_LOCATION = 4;

/**
 * Every profile of every installed supported browser (only `preference`'s when it names one), with whether it loads
 * the unpacked extension `extensionId`. Reads `Local State` and each profile's `Preferences` and `Secure Preferences`,
 * which Chrome rewrites a few seconds after a change; unreadable files count as absent.
 */
export async function findUnpackedInstalls(
	extensionId: string,
	options: ChromiumLocations = {},
	preference: RelayBrowserPreference = "auto",
): Promise<ChromiumProfileInstall[]> {
	const found: ChromiumProfileInstall[] = [];
	for (const { definition, dir } of userDataDirs(options)) {
		if (preference !== "auto" && definition.id !== preference) continue;
		const browser = definition.name;
		const profiles = jsonAt(await readJson(path.join(dir, "Local State")), "profile", "info_cache");
		if (!isRecord(profiles)) continue;
		for (const profileDir in profiles) {
			const name = jsonAt(profiles, profileDir, "name");
			found.push(
				await readProfileInstall(
					extensionId,
					path.join(dir, profileDir),
					browser,
					typeof name === "string" ? name : profileDir,
				),
			);
		}
	}
	return found;
}

/** Read the selected profile's extension status even if Chrome has not yet listed it in Local State. */
export async function readUnpackedInstall(
	extensionId: string,
	browser: ChromiumBrowser,
	profileDir: string,
): Promise<ChromiumProfileInstall> {
	const name = path.basename(profileDir);
	const state = await readJson(path.join(browser.dir, "Local State"));
	const displayName = jsonAt(state, "profile", "info_cache", name, "name");
	return readProfileInstall(
		extensionId,
		profileDir,
		browser.name,
		typeof displayName === "string" ? displayName : name,
	);
}

async function readProfileInstall(
	extensionId: string,
	profileDir: string,
	browser: string,
	profile: string,
): Promise<ChromiumProfileInstall> {
	const prefs = await readJson(path.join(profileDir, "Preferences"));
	const secure = await readJson(path.join(profileDir, "Secure Preferences"));
	const settingsOf = (file: unknown) => {
		const value = jsonAt(file, "extensions", "settings", extensionId);
		return isRecord(value) ? value : undefined;
	};
	const settings = settingsOf(secure) ?? settingsOf(prefs);
	const loaded = settings?.location === UNPACKED_LOCATION;
	const reasons = settings?.disable_reasons;
	const disabled =
		settings?.state === 0 ||
		(Array.isArray(reasons) ? reasons.length > 0 : typeof reasons === "number" && reasons !== 0);
	const secureDeveloperMode = jsonAt(secure, "extensions", "ui", "developer_mode");
	return {
		browser,
		profile,
		loaded,
		enabled: loaded && !disabled,
		// A protected pref: Secure Preferences holds it where Chrome tracks prefs (macOS, Windows).
		developerMode:
			typeof secureDeveloperMode === "boolean"
				? secureDeveloperMode
				: jsonAt(prefs, "extensions", "ui", "developer_mode") === true,
	};
}

/** The value at `keys` inside nested JSON objects, or undefined where the path breaks. */
function jsonAt(value: unknown, ...keys: string[]): unknown {
	for (const key of keys) {
		if (!isRecord(value)) return undefined;
		value = value[key];
	}
	return value;
}

async function readJson(file: string): Promise<unknown> {
	try {
		return await Bun.file(file).json();
	} catch {
		return undefined;
	}
}

function listDir(dir: string): Promise<string[]> {
	return fs.readdir(dir).catch(() => []);
}

/** An installed Chromium browser with the paths needed to stop, restart and seed-extract it. */
export interface ChromiumBrowser {
	/** The `browser.relayBrowser` value that selects it. */
	id: RelayBrowserId;
	name: string;
	/** Profile root holding `Local State`. */
	dir: string;
	/** Browser executable or launcher; the anchor for spawning it and for its resource packs. */
	executable: string;
	/** The browser's own Linux binary name; see {@link BrowserDefinition.linuxExe}. */
	linuxExe: string;
	app?: string;
	bundleId?: string;
	/** macOS OSCrypt keychain entry. */
	keychain: string;
	/** Directories that may hold `.pak` resources next to the build. */
	resourceDirs: string[];
}

/**
 * Resolves the browser executable on this platform, or undefined when it is not installed; `userDataDir` locates
 * per-user Windows installs.
 */
async function browserExecutable(
	browser: BrowserDefinition,
	platform: NodeJS.Platform,
	userDataDir: string,
): Promise<string | undefined> {
	if (platform === "linux") {
		for (const command of browser.linuxCommands ?? [browser.linux]) {
			const executable = Bun.which(command);
			if (executable) return executable;
		}
		return undefined;
	}
	let candidates: string[] = [];
	if (platform === "darwin") {
		const relative = path.join(browser.app, "Contents", "MacOS", browser.app.replace(/\.app$/, ""));
		candidates = [path.join(os.homedir(), "Applications", relative), path.join("/Applications", relative)];
	} else if (platform === "win32") {
		const relative = path.join(...browser.win.split("/"), "Application", browser.winExe);
		candidates = [
			path.join(process.env.ProgramFiles ?? "C:\\Program Files", relative),
			path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", relative),
			// Per-user installs (Canary always, Chrome without admin rights) sit beside the user data.
			path.join(path.dirname(userDataDir), "Application", browser.winExe),
		];
	}
	for (const candidate of candidates) {
		if (await Bun.file(candidate).exists()) return candidate;
	}
	return undefined;
}

/** Every supported browser that is installed and has a profile root. */
export async function installedChromiumBrowsers(options: ChromiumLocations = {}): Promise<ChromiumBrowser[]> {
	const platform = options.platform ?? process.platform;
	const installed: ChromiumBrowser[] = [];
	for (const { definition, dir } of userDataDirs(options)) {
		const executable = await browserExecutable(definition, platform, dir);
		if (!executable || !(await Bun.file(path.join(dir, "Local State")).exists())) continue;
		installed.push({
			id: definition.id,
			name: definition.name,
			dir,
			executable,
			linuxExe: definition.linuxExe,
			app: definition.app,
			bundleId: definition.bundleId,
			keychain: definition.keychain,
			resourceDirs: platform === "darwin" ? [] : [path.dirname(executable)],
		});
	}
	return installed;
}

/**
 * The browser `omp browser-relay` installs into and restarts: the one `preference` names, or for `auto` Google Chrome
 * when installed, else the first supported browser. Undefined when that browser is not installed; a named browser
 * never falls back to another.
 */
export async function relayChromiumBrowser(
	preference: RelayBrowserPreference,
	options: ChromiumLocations = {},
): Promise<ChromiumBrowser | undefined> {
	const browsers = await installedChromiumBrowsers(options);
	if (preference !== "auto") return browsers.find(browser => browser.id === preference);
	return browsers.find(browser => browser.id === "chrome") ?? browsers[0];
}

/** Display name of the browser `id` selects, for reporting that it is not installed. */
export function relayBrowserName(id: RelayBrowserId): string {
	return BROWSERS.find(definition => definition.id === id)?.name ?? id;
}

/** The profile Chrome itself used last, falling back to `Default`. */
export async function lastUsedProfile(userDataDir: string): Promise<string> {
	const lastUsed = jsonAt(await readJson(path.join(userDataDir, "Local State")), "profile", "last_used");
	if (
		typeof lastUsed === "string" &&
		lastUsed &&
		(await Bun.file(path.join(userDataDir, lastUsed, "Preferences")).exists())
	) {
		return lastUsed;
	}
	return "Default";
}

/** Whether a running instance of `browser` was launched with command-line switch `flag`. */
export function browserRunsWith(browser: ChromiumBrowser, flag: string): boolean {
	return chromiumProcesses(browser.executable, browser.linuxExe).some(({ command }) => command.includes(flag));
}

/** How long {@link stopBrowser} waits for a graceful quit before killing the browser. */
const QUIT_GRACE_MS = 15_000;
/** How long {@link stopBrowser} waits for killed processes to disappear, so a restart does not hand off to them. */
const KILL_GRACE_MS = 2_000;

/** Waits up to `ms` for every process of `browser` to exit; returns whether they all did. */
async function browserExited(browser: ChromiumBrowser, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		if (chromiumProcesses(browser.executable, browser.linuxExe).length === 0) return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(150);
	}
}

/**
 * Stops every instance of `browser`: quits it the way its own Exit does, then kills whatever still runs after
 * {@link QUIT_GRACE_MS}, e.g. a browser held open by a "Leave site?" dialog; its session survives for
 * `--restore-last-session`. Chrome rewrites preference files from memory, so a profile must not be edited while its
 * browser runs. Returns whether the browser was running.
 */
export async function stopBrowser(browser: ChromiumBrowser): Promise<boolean> {
	if (chromiumProcesses(browser.executable, browser.linuxExe).length === 0) return false;
	chromiumExit(browser.executable, browser.linuxExe);
	if (await browserExited(browser, QUIT_GRACE_MS)) return true;
	for (const { pid } of chromiumProcesses(browser.executable, browser.linuxExe)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Exited since the listing.
		}
	}
	await browserExited(browser, KILL_GRACE_MS);
	return true;
}

/**
 * Starts `browser` with command-line `args`; a running instance ignores them (on Windows and Linux it opens a window
 * instead), so stop it first. Detached, so the browser outlives omp: Windows kills attached children with the parent.
 */
export async function startBrowser(browser: ChromiumBrowser, args: readonly string[] = []): Promise<void> {
	if (process.platform === "darwin") {
		const extra = args.length > 0 ? ["--args", ...args] : [];
		if (browser.bundleId) await Bun.$`open -b ${browser.bundleId} ${extra}`.quiet().nothrow();
		else if (browser.app) await Bun.$`open -a ${path.join("/Applications", browser.app)} ${extra}`.quiet().nothrow();
		return;
	}
	Bun.spawn([browser.executable, ...args], { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
}

/** Resource packs that may carry the pref-hash seed; on macOS they sit in the framework's versioned Resources. */
export async function seedPaks(browser: ChromiumBrowser): Promise<string[]> {
	const dirs = [...browser.resourceDirs];
	if (process.platform === "darwin") {
		const frameworks = path.join(path.dirname(browser.executable), "..", "Frameworks");
		for (const version of await listDir(frameworks)) {
			const resources = path.join(frameworks, version, "Resources");
			if (await Bun.file(path.join(resources, "resources.pak")).exists()) dirs.push(resources);
		}
	}
	const paks: string[] = [];
	const addPaks = async (dir: string): Promise<void> => {
		for (const name of await listDir(dir)) {
			if (name === "resources.pak" || /^chrome_(100|200)_percent\.pak$/.test(name)) paks.push(path.join(dir, name));
		}
		for (const file of [path.join(dir, "en.lproj", "locale.pak"), path.join(dir, "locales", "en-US.pak")]) {
			if (await Bun.file(file).exists()) paks.push(file);
		}
	};
	for (const dir of dirs) {
		await addPaks(dir);
		// Windows keeps each build's packs one level down, beside chrome.exe's versioned directory.
		for (const version of await listDir(dir)) {
			if (/^\d+\./.test(version)) await addPaks(path.join(dir, version));
		}
	}
	return paks;
}
