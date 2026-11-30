import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { findUnpackedInstalls, installedChromiumBrowsers } from "../../src/tools/browser/relay/chromium-profiles";

const ID = "abcdefghijklmnopabcdefghijklmnop";

it("reports per profile whether the unpacked extension is loaded, switched on, and Developer mode", async () => {
	await using home = await TempDir.create("@omp-chromium-profiles-");
	const write = (file: string, data: unknown) =>
		Bun.write(home.join("Library/Application Support", file), typeof data === "string" ? data : JSON.stringify(data));
	const extension = (setting: object) => ({ extensions: { settings: { [ID]: setting } } });
	const info_cache = { Default: { name: "Work" }, "Profile 1": { name: "Home" }, "Profile 2": { name: "Spare" } };
	await write("Google/Chrome/Local State", { profile: { info_cache } });
	// Load unpacked records the extension in Secure Preferences on macOS.
	await write("Google/Chrome/Default/Preferences", { extensions: { ui: { developer_mode: true } } });
	await write("Google/Chrome/Default/Secure Preferences", extension({ location: 4, disable_reasons: [] }));
	await write("Google/Chrome/Profile 1/Preferences", extension({ location: 4, disable_reasons: [1] }));
	// Same id from the Web Store (location 1) is not this folder; unparsable prefs count as absent.
	await write("Google/Chrome/Profile 2/Secure Preferences", extension({ location: 1 }));
	await write("Google/Chrome/Profile 2/Preferences", "{");
	// A browser without Local State is not installed.
	await write("Chromium/Default/Secure Preferences", extension({ location: 4 }));

	await write("net.imput.helium/Local State", { profile: { info_cache: { Default: { name: "Personal" } } } });
	await write("net.imput.helium/Default/Secure Preferences", {
		extensions: { settings: { [ID]: { location: 4, disable_reasons: [] } }, ui: { developer_mode: true } },
	});

	const chrome = { browser: "Google Chrome", loaded: true, enabled: false, developerMode: false };
	expect(await findUnpackedInstalls(ID, { platform: "darwin", home: home.path() })).toEqual([
		{ ...chrome, profile: "Work", enabled: true, developerMode: true },
		{ ...chrome, profile: "Home" },
		{ ...chrome, profile: "Spare", loaded: false },
		{ browser: "Helium", profile: "Personal", loaded: true, enabled: true, developerMode: true },
	]);
});

it("finds a Linux browser by its executable name, not by its profile directory name", async () => {
	await using home = await TempDir.create("@omp-chromium-profiles-");
	await Bun.write(home.join(".config/net.imput.helium/Local State"), "{}");
	using _which = vi
		.spyOn(Bun, "which")
		.mockImplementation(command => (command === "helium" ? "/opt/helium/helium" : null));

	const installed = await installedChromiumBrowsers({ platform: "linux", home: home.path() });
	expect(installed.map(browser => [browser.name, browser.dir, browser.executable])).toEqual([
		["Helium", home.join(".config/net.imput.helium"), "/opt/helium/helium"],
	]);
});

it("finds a Windows browser that is installed for the current user only", async () => {
	await using home = await TempDir.create("@omp-chromium-profiles-");
	const localAppData = home.join("AppData/Local");
	await Bun.write(path.join(localAppData, "imput", "Helium", "User Data", "Local State"), "{}");
	const executable = path.join(localAppData, "imput", "Helium", "Application", "chrome.exe");
	await Bun.write(executable, "");

	const installed = await installedChromiumBrowsers({ platform: "win32", localAppData });
	expect(installed.map(browser => [browser.name, browser.executable])).toEqual([["Helium", executable]]);
});
