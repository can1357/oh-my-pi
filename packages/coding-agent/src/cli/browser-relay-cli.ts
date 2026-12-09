/**
 * `omp browser-relay` implementation: install and sync the omp Chrome extension, restart Chrome without the debugging
 * infobar, and run its native host (which serves the browser relay while Chrome runs). Standalone CLI command —
 * console output here is intentional user-facing output.
 */

import { Settings } from "../config/settings";
import { installRelayInChrome, resolveChromeInstallTarget } from "../tools/browser/relay/chrome";
import {
	browserRunsWith,
	findUnpackedInstalls,
	readUnpackedInstall,
	relayBrowserName,
	relayChromiumBrowser,
	startBrowser,
	stopBrowser,
} from "../tools/browser/relay/chromium-profiles";
import { defaultRelayExtensionDir, extensionIdForPath } from "../tools/browser/relay/extension-files";
import { installRelayExtension, registeredRelayExtensionIds, syncRelayInstalls } from "../tools/browser/relay/installs";
import { runNativeHost } from "../tools/browser/relay/native-host";
import { registerRelayNativeHost } from "../tools/browser/relay/native-host-manifest";
import { cfgBrowserRelayBrowser, type RelayBrowserPreference } from "../tools/browser/settings";

/** Subcommands supported by `omp browser-relay`. */
export const BROWSER_RELAY_ACTIONS = ["install", "sync", "chill", "native-host"] as const;

/** Chrome switch that hides the "started debugging this browser" infobar from `chrome.debugger` extensions. */
const SILENT_DEBUGGER_SWITCH = "--silent-debugger-extension-api";

/** Selected browser-relay subcommand. */
export type BrowserRelayAction = (typeof BROWSER_RELAY_ACTIONS)[number];

/** Parsed browser-relay command and options. */
export interface BrowserRelayCommandArgs {
	action: BrowserRelayAction;
	/** Install target directory; defaults to ~/.omp/browser-relay/extension. */
	dir?: string;
	/** Install into real Chrome profiles (default true; `--no-chrome` falls back to the manual steps). */
	chrome?: boolean;
	/** Chrome profile directory name for the unattended install (default: last used). */
	profile?: string;
}

/** Run a relay lifecycle command or the native messaging host. */
export async function runBrowserRelayCommand(args: BrowserRelayCommandArgs): Promise<void> {
	switch (args.action) {
		case "install":
			return runInstall(args);
		case "sync":
			return runSync();
		case "chill":
			return runChill();
		case "native-host":
			return runNativeHost();
	}
}

async function runSync(): Promise<void> {
	const results = await syncRelayInstalls();
	if (results.length === 0) {
		console.log("No omp extension directories registered. Use `omp browser-relay install` to register one.");
		return;
	}
	let failed = false;
	for (const result of results) {
		if (result.status === "failed") {
			failed = true;
			console.error(`${result.dir}: failed (${result.error})`);
		} else {
			console.log(`${result.dir}: ${result.status}`);
		}
	}
	if (failed) process.exitCode = 1;
}

/** Why no browser was selected: none is installed, or not the one `browser.relayBrowser` names. */
function missingBrowserMessage(preference: RelayBrowserPreference): string {
	if (preference === "auto") return "No supported Chromium browser was found.";
	return `${relayBrowserName(preference)} is not installed (browser.relayBrowser is "${preference}").`;
}

/**
 * Restarts the relay browser with {@link SILENT_DEBUGGER_SWITCH}, restoring its tabs. Quits gracefully and gives up
 * rather than kill a browser held open by a "Leave site?" dialog.
 */
async function runChill(): Promise<void> {
	const preference = cfgBrowserRelayBrowser.get(await Settings.init());
	const browser = await relayChromiumBrowser(preference);
	if (!browser) {
		console.error(missingBrowserMessage(preference));
		process.exitCode = 1;
		return;
	}
	let restarted: boolean;
	try {
		restarted = await stopBrowser(browser, { timeoutMs: 20_000, force: false });
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
		return;
	}
	await startBrowser(browser, [SILENT_DEBUGGER_SWITCH, "--restore-last-session"]);
	const deadline = Date.now() + 10_000;
	while (!browserRunsWith(browser, SILENT_DEBUGGER_SWITCH)) {
		if (Date.now() >= deadline) {
			console.error(
				`${browser.name} launched, but ${SILENT_DEBUGGER_SWITCH} was not detected; check chrome://version.`,
			);
			process.exitCode = 1;
			return;
		}
		await Bun.sleep(250);
	}
	console.log(`${restarted ? "Restarted" : "Started"} ${browser.name} with ${SILENT_DEBUGGER_SWITCH}.`);
}

async function runInstall(args: BrowserRelayCommandArgs): Promise<void> {
	const preference = cfgBrowserRelayBrowser.get(await Settings.init());
	const dir = await installRelayExtension(args.dir ?? defaultRelayExtensionDir());
	await registerRelayNativeHost(await registeredRelayExtensionIds());
	console.log(`Installed the omp extension to ${dir}`);
	const extensionId = extensionIdForPath(dir);
	const browserName = preference === "auto" ? "Chrome" : relayBrowserName(preference);
	const requestedProfile = args.chrome === false ? undefined : args.profile;
	const target =
		requestedProfile === undefined ? undefined : await resolveChromeInstallTarget(preference, requestedProfile);
	const targetLabel =
		requestedProfile === undefined
			? undefined
			: target
				? `${target.browser.name} (${requestedProfile})`
				: `${browserName} profile "${requestedProfile}"`;
	const readProfiles = async () => {
		if (target) return [await readUnpackedInstall(extensionId, target.browser, target.profileDir)];
		// A named browser is installed into whether or not another browser already loads the extension.
		return requestedProfile === undefined ? findUnpackedInstalls(extensionId, {}, preference) : [];
	};
	let profiles = await readProfiles();

	if (args.chrome !== false && !profiles.some(profile => profile.loaded)) {
		try {
			const installTarget = requestedProfile === undefined ? await resolveChromeInstallTarget(preference) : target;
			if (installTarget) {
				const restarted = await installRelayInChrome(dir, installTarget);
				console.log(
					`Registered in ${installTarget.browser.name} (${installTarget.profileDir})` +
						`${restarted ? `; ${installTarget.browser.name} was restarted` : ""}.`,
				);
				const deadline = Date.now() + 8_000;
				for (;;) {
					profiles = await readProfiles();
					if (profiles.some(profile => profile.loaded) || Date.now() >= deadline) break;
					await Bun.sleep(250);
				}
				if (targetLabel && !profiles.some(profile => profile.loaded)) {
					console.error(`Could not detect the extension in ${targetLabel} after registration.`);
				}
			} else if (targetLabel || preference !== "auto") {
				console.error(
					`Could not register the extension${targetLabel ? ` in ${targetLabel}` : ""}: ${missingBrowserMessage(preference)}`,
				);
			}
		} catch (error) {
			console.error(
				`Could not register the extension in ${targetLabel ?? browserName}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const loaded = profiles.filter(profile => profile.loaded);
	for (const { browser, profile, enabled } of loaded) {
		const name =
			requestedProfile !== undefined && profile !== requestedProfile ? `${profile}; ${requestedProfile}` : profile;
		console.log(
			enabled
				? `${browser} (${name}) has it loaded and reloads into this build by itself once idle.`
				: `${browser} (${name}) has it loaded but switched off; turn it on in chrome://extensions.`,
		);
	}
	if (loaded.length > 0) {
		console.log("");
		console.log(
			`Optional: \`omp config set browser.relay true\` makes the browser tool drive this ${browserName} by default.`,
		);
		return;
	}
	const developerMode = profiles.some(profile => profile.developerMode);
	console.log("");
	console.log(
		targetLabel
			? `To load the extension manually in ${targetLabel}:`
			: `No ${browserName} profile has it loaded yet. ${browserName} reserves that for you, once:`,
	);
	console.log(
		`  open chrome://extensions${developerMode ? "" : ", turn on Developer mode"}, click "Load unpacked" and pick ${dir}`,
	);
	console.log(
		"From then on omp updates and reloads it by itself. Its toolbar badge shows 'on' while its native host serves the relay.",
	);
	console.log(
		`Optional: \`omp config set browser.relay true\` makes the browser tool drive this ${browserName} by default.`,
	);
}
