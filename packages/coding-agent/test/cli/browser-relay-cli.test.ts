import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { extensionIdForPath, relayExtensionFiles } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { installRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/installs";
import * as installs from "@oh-my-pi/pi-coding-agent/tools/browser/relay/installs";
import * as chromeInstall from "@oh-my-pi/pi-coding-agent/tools/browser/relay/chrome/install";
import * as chromiumProfiles from "@oh-my-pi/pi-coding-agent/tools/browser/relay/chromium-profiles";
import * as nativeHostManifest from "@oh-my-pi/pi-coding-agent/tools/browser/relay/native-host-manifest";
import { runBrowserRelayCommand } from "@oh-my-pi/pi-coding-agent/cli/browser-relay-cli";
import { serveRelayLink } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/native-relay";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { $ } from "bun";
import { relayExtensionNotice } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type { FromNativeHost, ToNativeHost } from "../../../browser-relay/extension/messages";

/**
 * The worker's port to omp's native host. Like the host Chrome starts, it serves the worker's `link` with omp's relay
 * link on `relayPort`; {@link close} ends the host's side, as when the worker stops.
 */
class NativeHostPort {
	readonly #relayPort: number;
	readonly #listeners: Array<(message: FromNativeHost) => void> = [];
	readonly #inbox: ToNativeHost[] = [];
	#waiting: PromiseWithResolvers<ToNativeHost | null> | undefined;
	#closed = false;
	readonly onMessage = {
		addListener: (listener: (message: FromNativeHost) => void) => this.#listeners.push(listener),
	};
	readonly onDisconnect = { addListener() {} };

	constructor(relayPort: number) {
		this.#relayPort = relayPort;
	}

	postMessage(message: ToNativeHost): void {
		if (this.#closed) return;
		if (message.t === "link") {
			void serveRelayLink({
				port: this.#relayPort,
				extensionId: message.extensionId,
				next: () => this.#next(),
				send: reply => this.#deliver(reply),
				relayLine: line => this.#deliver({ t: "relay", line }),
				log() {},
			});
			return;
		}
		if (this.#waiting) {
			this.#waiting.resolve(message);
			this.#waiting = undefined;
		} else {
			this.#inbox.push(message);
		}
	}

	disconnect(): void {
		this.close();
	}

	close(): void {
		this.#closed = true;
		this.#waiting?.resolve(null);
		this.#waiting = undefined;
	}

	#next(): Promise<ToNativeHost | null> {
		const queued = this.#inbox.shift();
		if (queued) return Promise.resolve(queued);
		if (this.#closed) return Promise.resolve(null);
		this.#waiting = Promise.withResolvers();
		return this.#waiting.promise;
	}

	#deliver(message: FromNativeHost): void {
		if (this.#closed) return;
		for (const listener of this.#listeners) listener(message);
	}
}

/**
 * Run an installed `background.js` as Chrome would, linked through the native host to the relay on `port`, with
 * `manifest` as what `chrome.runtime.getManifest()` returns. Returns a stop function that ends the worker's host links.
 */
function runExtensionWorker(script: string, port: number, manifest: object): () => void {
	const hosts: NativeHostPort[] = [];
	const event = { addListener() {}, removeListener() {} };
	// Only storage defaults and the runtime's identity/native link need real behavior; `inert` covers the rest.
	const known = {
		storage: {
			local: {
				get: (defaults: Record<string, unknown>) => Promise.resolve({ ...defaults }),
				set: () => Promise.resolve(),
			},
			session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
		},
		runtime: {
			id: "abcdefghijklmnopabcdefghijklmnop",
			getManifest: () => manifest,
			connectNative: () => {
				const host = new NativeHostPort(port);
				hosts.push(host);
				return host;
			},
		},
	};
	// Every API the worker touches beyond the relay path (side panel, ports, overlay messaging, notifications…) is
	// inert here: `on*` members are events, anything else resolves to an empty list.
	const inert = (members: object): object =>
		new Proxy(members, {
			get(target, name, receiver) {
				if (Reflect.has(target, name)) {
					const value: unknown = Reflect.get(target, name, receiver);
					return typeof value === "object" && value !== null && !Array.isArray(value) ? inert(value) : value;
				}
				if (typeof name !== "string") return undefined;
				if (name.startsWith("on")) return event;
				return inert(Object.assign(() => Promise.resolve([]), {}));
			},
		});
	new Function("chrome", "navigator", script)(inert(known), { userAgent: "Mozilla/5.0 Chrome/154.0.0.0" });
	return () => {
		for (const host of hosts) host.close();
	};
}

describe("omp browser-relay install", () => {
	let dir: TempDir;
	let relay: RelayServer | undefined;
	let stopWorker: (() => void) | undefined;

	beforeEach(async () => {
		dir = await TempDir.create("@omp-relay-install-");
		spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		stopWorker?.();
		relay?.stop();
		stopWorker = undefined;
		relay = undefined;
		mock.restore();
		await dir.remove();
	});

	it("stamps the installing omp's version into the extension manifest", async () => {
		// The shared registry stays inside the test's directory, never the user's.
		const installed = await installRelayExtension(dir.join("extension"), { registryFile: dir.join("installs.json") });
		const registry = await Bun.file(dir.join("installs.json")).json();
		expect(registry.installs.map((row: { dir: string }) => row.dir)).toContain(installed);
		const manifest = await Bun.file(dir.join("extension/manifest.json")).json();
		expect(manifest.version_name).toBe(VERSION);
		expect(manifest.manifest_version).toBe(3);
	});

	it("leaves Chrome alone when the named --profile already loads the extension", async () => {
		const browser = {
			name: "Google Chrome",
			dir: dir.join("chrome"),
			executable: dir.join("google-chrome"),
			keychain: "Chrome Safe Storage",
			resourceDirs: [],
		};
		spyOn(installs, "installRelayExtension").mockImplementation(async target => target);
		spyOn(installs, "registeredRelayExtensionIds").mockResolvedValue([]);
		spyOn(nativeHostManifest, "registerRelayNativeHost").mockResolvedValue(undefined);
		spyOn(chromeInstall, "resolveChromeInstallTarget").mockResolvedValue({ browser, profileDir: "Default" });
		// Only the named profile dir reports the extension loaded, so a gate that reads any other profile reinstalls.
		spyOn(chromiumProfiles, "readUnpackedInstall").mockImplementation(async (_id, _browser, profileDir) => ({
			browser: "Google Chrome",
			profile: profileDir,
			loaded: profileDir === "Default",
			enabled: true,
			developerMode: true,
		}));
		const install = spyOn(chromeInstall, "installRelayInChrome").mockResolvedValue(false);

		await runBrowserRelayCommand({ action: "install", dir: dir.join("extension"), profile: "Default" });

		expect(install).not.toHaveBeenCalled();
	});

	it("leaves Chrome alone when a profile already loads the extension and no --profile is given", async () => {
		spyOn(installs, "installRelayExtension").mockImplementation(async target => target);
		spyOn(installs, "registeredRelayExtensionIds").mockResolvedValue([]);
		spyOn(nativeHostManifest, "registerRelayNativeHost").mockResolvedValue(undefined);
		spyOn(chromiumProfiles, "findUnpackedInstalls").mockResolvedValue([
			{ browser: "Google Chrome", profile: "Chris", loaded: true, enabled: true, developerMode: true },
		]);
		const browser = {
			name: "Google Chrome",
			dir: dir.join("chrome"),
			executable: dir.join("google-chrome"),
			keychain: "Chrome Safe Storage",
			resourceDirs: [],
		};
		spyOn(chromeInstall, "resolveChromeInstallTarget").mockResolvedValue({ browser, profileDir: "Default" });
		const install = spyOn(chromeInstall, "installRelayInChrome").mockResolvedValue(false);

		await runBrowserRelayCommand({ action: "install", dir: dir.join("extension") });

		expect(install).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")("installs into --profile despite another load", async () => {
		const home = await fs.realpath(dir.path());
		const config = path.join(home, "config");
		const chrome = path.join(config, "google-chrome");
		const bin = path.join(home, "bin");
		const executable = path.join(bin, "google-chrome");
		const extension = path.join(home, "extension");
		const id = extensionIdForPath(extension);
		const work = Bun.file(path.join(chrome, "Default", "Preferences"));
		const personal = Bun.file(path.join(chrome, "Profile 1", "Preferences"));
		const disabled = { extensions: { settings: { [id]: { location: 4, disable_reasons: [1] } } } };
		await Bun.write(executable, "#!/bin/sh\nexit 1\n");
		await fs.chmod(executable, 0o755);
		await Bun.write(
			path.join(chrome, "Local State"),
			JSON.stringify({
				profile: {
					last_used: "Profile 1",
					info_cache: { Default: { name: "Work" }, "Profile 1": { name: "Chris" } },
				},
			}),
		);
		await Bun.write(work, "{}");
		await Bun.write(personal, JSON.stringify(disabled));

		const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
		const result = await $`${process.execPath} ${cli} browser-relay install --profile Default --dir ${extension}`
			.env({
				...process.env,
				HOME: home,
				PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
				PI_CONFIG_DIR: ".omp",
				XDG_CONFIG_HOME: config,
				XDG_DATA_HOME: path.join(home, "data"),
				XDG_STATE_HOME: path.join(home, "state"),
				XDG_CACHE_HOME: path.join(home, "cache"),
			})
			.quiet();
		expect((await work.json()).extensions.settings[id]).toMatchObject({ location: 4, path: extension });
		expect(await personal.json()).toEqual(disabled);
		expect(result.text()).toContain("Google Chrome (Work; Default) has it loaded");
		expect(result.text()).not.toContain("Google Chrome (Chris)");
	});

	it("reports the omp that installed the running script when Chrome restarts onto a newer manifest", async () => {
		// After reinstalling, a Chrome restart re-reads manifest.json but keeps running the old service worker.
		const port = await findFreeCdpPort();
		const settled = Promise.withResolvers<void>();
		relay = startRelayServer({
			port,
			group: false,
			installRegistryFile: dir.join("installs.json"),
			log: message => {
				// The relay hides an outdated extension's version while it checks whether it may rewrite its files;
				// this worker is no registered install, so the check ends with the update stopped.
				if (message === "extension update stopped") settled.resolve();
			},
		});
		const runningScript = (await relayExtensionFiles("18.6.1"))["background.js"]!;
		const manifestOnDisk = JSON.parse((await relayExtensionFiles(VERSION))["manifest.json"]!);
		stopWorker = runExtensionWorker(runningScript, port, manifestOnDisk);
		await settled.promise;
		expect(await relayExtensionNotice(`http://127.0.0.1:${port}`)).toContain(
			`installed by omp 18.6.1; this is omp ${VERSION}`,
		);
	});
});
