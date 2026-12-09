import { afterEach, expect, it, vi } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { findUnpackedInstalls, relayChromiumBrowser } from "../../src/tools/browser/relay/chromium-profiles";

afterEach(() => {
	vi.restoreAllMocks();
});

const ID = "abcdefghijklmnopabcdefghijklmnop";

it("reports per profile whether the unpacked extension is loaded, switched on, and Developer mode", async () => {
	await using home = await TempDir.create("omp-chromium-profiles-");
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

	const chrome = { browser: "Google Chrome", loaded: true, enabled: false, developerMode: false };
	expect(await findUnpackedInstalls(ID, { platform: "darwin", home: home.path() })).toEqual([
		{ ...chrome, profile: "Work", enabled: true, developerMode: true },
		{ ...chrome, profile: "Home" },
		{ ...chrome, profile: "Spare", loaded: false },
	]);
});

it("scans only the named browser's profiles, so Chrome loading the extension does not satisfy a Helium install", async () => {
	await using home = await TempDir.create("omp-chromium-scoped-");
	const write = (file: string, data: unknown) => Bun.write(home.join(".config", file), JSON.stringify(data));
	const info_cache = { Default: { name: "Main" } };
	await write("google-chrome/Local State", { profile: { info_cache } });
	await write("google-chrome/Default/Preferences", { extensions: { settings: { [ID]: { location: 4 } } } });
	await write("net.imput.helium/Local State", { profile: { info_cache } });
	const options = { platform: "linux" as const, home: home.path() };

	expect((await findUnpackedInstalls(ID, options)).filter(install => install.loaded)).toHaveLength(1);
	expect(await findUnpackedInstalls(ID, options, "helium")).toEqual([
		{ browser: "Helium", profile: "Main", loaded: false, enabled: false, developerMode: false },
	]);
});

it("selects the browser browser.relayBrowser names and never another one in its place", async () => {
	await using home = await TempDir.create("omp-chromium-select-");
	for (const dir of ["google-chrome", "BraveSoftware/Brave-Browser", "net.imput.helium"]) {
		await Bun.write(home.join(".config", dir, "Local State"), "{}");
	}
	// Brave's deb launcher and Helium's AUR launcher are named apart from their user data directories.
	let launchers = ["google-chrome", "brave-browser", "helium-browser"];
	vi.spyOn(Bun, "which").mockImplementation(command => (launchers.includes(command) ? `/usr/bin/${command}` : null));
	const options = { platform: "linux" as const, home: home.path() };

	expect((await relayChromiumBrowser("auto", options))?.name).toBe("Google Chrome");
	expect(await relayChromiumBrowser("brave", options)).toMatchObject({
		name: "Brave",
		executable: "/usr/bin/brave-browser",
	});
	expect(await relayChromiumBrowser("helium", options)).toMatchObject({
		name: "Helium",
		dir: home.join(".config/net.imput.helium"),
		executable: "/usr/bin/helium-browser",
	});
	// With Chrome gone, naming it finds nothing rather than another installed browser.
	launchers = ["brave-browser", "helium-browser"];
	expect(await relayChromiumBrowser("chrome", options)).toBeUndefined();
});
