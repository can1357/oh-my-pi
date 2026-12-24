import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getActiveProfile,
	getBrowserRelayInstallRegistryFile,
	isRecord,
	setProfile,
	TempDir,
	VERSION,
} from "@oh-my-pi/pi-utils";
import * as utils from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import * as discovery from "../../src/tools/browser/relay/discovery";
import { syncRelayAfterVerifiedUpdate } from "../../src/cli/update-cli";
import { findFreeCdpPort } from "../../src/tools/browser/attach";
import {
	extensionIdForPath,
	loadRelayExtension,
	writeRelayExtension,
} from "../../src/tools/browser/relay/extension-files";
import {
	installRelayExtension,
	readRelayInstallRegistry,
	readRelayInstalls,
	syncRelayInstalls,
} from "../../src/tools/browser/relay/installs";
import { refreshRelayNativeHost, writeRelayNativeHost } from "../../src/tools/browser/relay/native-host-manifest";
import { type RelayServer, startRelayServer } from "../../src/tools/browser/relay/server";

const OLD = "1.2.3";
const MANIFEST = "sh.omp.browser.json";

let home: TempDir;
let registryFile: string;
let relay: RelayServer | undefined;
const sockets: WebSocket[] = [];

beforeEach(async () => {
	home = await TempDir.create("omp-relay-installs-");
	registryFile = home.join("state", "installs.json");
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	relay?.stop();
	relay = undefined;
	await home.remove();
});

const install = (folder: string) => installRelayExtension(home.join(folder), { registryFile });

async function startRelay() {
	const port = await findFreeCdpPort();
	relay = startRelayServer({ port, group: false, installRegistryFile: registryFile });
	return { port };
}

describe("browser relay install registry", () => {
	it("leaves another omp's launcher alone on a checkout's startup, until that omp is gone or asked to sync", async () => {
		const extension = await install("extension");
		const dir = path.dirname(registryFile);
		const other = home.join("other omp's", "cli.ts");
		await Bun.write(other, "");
		const host = { dir, home: dir, command: [process.execPath, other] };
		const {
			manifests: [manifest],
		} = await writeRelayNativeHost([], host);
		expect(manifest).toBeDefined();
		const launcher = path.join(dir, process.platform === "win32" ? "native-host.cmd" : "native-host");
		const original = await Bun.file(launcher).text();

		// Even a broken sync must only see disposable browser directories.
		const browserHome = home.join("browser-home");
		const {
			manifests: [userManifestPath],
		} = await writeRelayNativeHost([], { ...host, dir: browserHome, home: browserHome, configHome: browserHome });
		const userManifest = Bun.file(userManifestPath!);
		const userRegistration = await userManifest.text();
		const script = `
			import { syncRelayInstalls } from "./src/tools/browser/relay/installs.ts";
			const [registryFile, mode] = process.argv.slice(1);
			console.log(JSON.stringify(await syncRelayInstalls({ registryFile, mode })));
		`;
		const sync = async (mode: "startup" | "explicit") => {
			const results = await $`${process.execPath} -e ${script} ${registryFile} ${mode}`
				.cwd(path.resolve(import.meta.dir, "../.."))
				.env({ ...process.env, HOME: browserHome, USERPROFILE: browserHome, XDG_CONFIG_HOME: browserHome })
				.quiet()
				.json();
			expect(await userManifest.text()).toBe(userRegistration);
			return results;
		};

		expect(await sync("startup")).toEqual([]);
		expect(await Bun.file(launcher).text()).toBe(original);

		await fs.rm(other);
		expect(await sync("startup")).not.toEqual([]);
		expect(await Bun.file(launcher).text()).not.toBe(original);

		await Bun.write(other, "");
		await writeRelayNativeHost([], host);
		await sync("explicit");
		expect(await Bun.file(launcher).text()).not.toBe(original);
		expect((await Bun.file(manifest!).json()).allowed_origins).toEqual([
			`chrome-extension://${extensionIdForPath(extension)}/`,
		]);
	});

	it("discovers a relay only when changed install files need a reload", async () => {
		const defaultDir = home.join("extension");
		const registry = spyOn(utils, "getBrowserRelayInstallRegistryFile").mockReturnValue(registryFile);
		const discover = spyOn(discovery, "discoverRelayEndpoints").mockResolvedValue([]);
		try {
			expect(await syncRelayInstalls({ defaultDir, mode: "startup" })).toEqual([]);
			expect(discover).not.toHaveBeenCalled();
			await installRelayExtension(defaultDir, { defaultDir });
			expect(discover).toHaveBeenCalledTimes(1);
			await installRelayExtension(defaultDir, { defaultDir });
			expect(discover).toHaveBeenCalledTimes(1);
		} finally {
			discover.mockRestore();
			registry.mockRestore();
		}
	});

	it("uses the same registry path across omp profiles", () => {
		const previous = getActiveProfile();
		try {
			setProfile(undefined);
			const defaultRegistry = getBrowserRelayInstallRegistryFile();
			setProfile("browser-relay-testing");
			expect(getBrowserRelayInstallRegistryFile()).toBe(defaultRegistry);
		} finally {
			setProfile(previous);
		}
	});

	it("keeps an existing default install and records path aliases as one canonical custom install", async () => {
		expect(await readRelayInstallRegistry(registryFile)).toEqual({
			installs: [],
		});
		const defaultDir = home.join("default extension");
		await writeRelayExtension(defaultDir, OLD);
		const canonicalDefault = await fs.realpath(defaultDir);
		const customDir = home.join("custom extension");
		const alias = home.join("alias");
		await fs.mkdir(customDir);
		await fs.symlink(customDir, alias, process.platform === "win32" ? "junction" : "dir");
		const options = { registryFile, defaultDir };

		const canonical = await installRelayExtension(alias, options);
		await installRelayExtension(customDir, options);

		expect(canonical).toBe(await fs.realpath(customDir));
		const registry = await readRelayInstallRegistry(registryFile);
		expect(registry.installs).toEqual([
			{ dir: canonical, ompVersion: VERSION, writtenAt: expect.any(Number) },
			{
				dir: canonicalDefault,
				ompVersion: null,
				writtenAt: expect.any(Number),
			},
		]);
		expect(await readRelayInstalls(options)).toEqual([
			{ dir: canonical, version: VERSION, missing: false },
			{ dir: canonicalDefault, version: null, missing: false },
		]);
	});

	it("syncs stale files, reports a deleted install without recreating it, and skips an already-synced startup", async () => {
		const installed = await install("present");
		const missing = await install("deleted");
		await writeRelayExtension(installed, OLD);
		await fs.rm(missing, { recursive: true });

		expect(await syncRelayInstalls({ registryFile, mode: "startup" })).toEqual([
			{ dir: installed, status: "written", ompVersion: VERSION },
			{ dir: missing, status: "missing" },
		]);
		expect(await fs.stat(missing).catch(() => undefined)).toBeUndefined();
		expect(await readRelayInstallRegistry(registryFile)).toMatchObject({
			lastSynced: `${VERSION}+${(await loadRelayExtension()).build}`,
		});
		expect(await readRelayInstalls({ registryFile })).toEqual([
			{ dir: installed, version: VERSION, missing: false },
			{ dir: missing, version: VERSION, missing: true },
		]);
		expect(await syncRelayInstalls({ registryFile, mode: "startup" })).toEqual([]);
		expect(await syncRelayInstalls({ registryFile })).toEqual([
			{ dir: installed, status: "up to date", ompVersion: VERSION },
			{ dir: missing, status: "missing" },
		]);
	});
});

async function connectExtension(
	port: number,
	extensionId: string,
	stamp: { ompVersion: string; ompBuild?: string },
): Promise<{ reloaded: Promise<void> }> {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, {
		headers: { Origin: `chrome-extension://${extensionId}` },
	});
	sockets.push(ws);
	const opened = Promise.withResolvers<void>();
	const reload = Promise.withResolvers<void>();
	ws.addEventListener("open", () => opened.resolve(), { once: true });
	ws.addEventListener("message", message => {
		if (typeof message.data !== "string") return;
		const parsed: unknown = JSON.parse(message.data);
		if (isRecord(parsed) && parsed.t === "reload") reload.resolve();
	});
	await opened.promise;
	ws.send(
		JSON.stringify({
			t: "hello",
			instanceId: "chrome-test",
			userAgent: "test",
			browserVersion: "Chrome/155.0.0.0",
			...stamp,
			reloadProtocol: 1,
			tabs: [],
			attachedTabIds: [],
		}),
	);
	return { reloaded: reload.promise };
}

describe("outdated extension reload", () => {
	it("reloads a registered extension running another build than its folder holds, without rewriting the folder", async () => {
		const dir = await install("checkout install");
		const script = await Bun.file(path.join(dir, "background.js")).text();
		const { port } = await startRelay();

		const { reloaded } = await connectExtension(port, extensionIdForPath(dir), {
			ompVersion: VERSION,
			ompBuild: "0000000000000000",
		});
		await reloaded;
		expect(await Bun.file(path.join(dir, "background.js")).text()).toBe(script);
	});
});

describe("Chrome native host install", () => {
	const pathCases: Array<{ platform: NodeJS.Platform; roots: string[] }> = [
		{
			platform: "darwin",
			roots: [
				"Google/Chrome",
				"Google/Chrome Beta",
				"Google/Chrome Dev",
				"Google/Chrome Canary",
				"Chromium",
				"BraveSoftware/Brave-Browser",
				"net.imput.helium",
			].map(browser => `Library/Application Support/${browser}/NativeMessagingHosts`),
		},
		{
			platform: "linux",
			roots: [
				"google-chrome",
				"google-chrome-beta",
				"google-chrome-unstable",
				"google-chrome-canary",
				"chromium",
				"BraveSoftware/Brave-Browser",
				"net.imput.helium",
			].map(browser => `.config/${browser}/NativeMessagingHosts`),
		},
		{ platform: "win32", roots: [".omp/browser-relay"] },
	];
	for (const { platform, roots } of pathCases) {
		it(`writes a native host manifest admitting every install's ID to every ${platform} browser location`, async () => {
			const dir = home.join(".omp/browser-relay");
			const ids = [
				"pppppppppppppppppppppppppppppppp",
				"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				"pppppppppppppppppppppppppppppppp",
			];
			const { manifests: targets } = await writeRelayNativeHost(ids, {
				platform,
				home: home.path(),
				dir,
				command: [process.execPath],
			});
			expect(targets).toEqual(roots.map(root => home.join(root, MANIFEST)));
			for (const target of targets) {
				expect(await Bun.file(target).json()).toEqual({
					name: "sh.omp.browser",
					description: "omp browser native messaging host",
					path: path.join(dir, platform === "win32" ? "native-host.cmd" : "native-host"),
					type: "stdio",
					allowed_origins: [
						"chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
						"chrome-extension://pppppppppppppppppppppppppppppppp/",
					],
				});
			}
		});
	}

	it("refreshes the other browsers' manifests when one cannot be updated, and reports that one", async () => {
		const options = {
			platform: "darwin" as const,
			home: home.path(),
			dir: home.join(".omp/browser-relay"),
			command: [process.execPath],
		};
		await writeRelayNativeHost([], options);
		const support = home.join("Library/Application Support");
		const chrome = path.join(support, "Google/Chrome/NativeMessagingHosts", MANIFEST);
		const brave = path.join(support, "BraveSoftware/Brave-Browser/NativeMessagingHosts", MANIFEST);
		await fs.rm(brave);
		await fs.mkdir(brave);

		const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		expect((await refreshRelayNativeHost([id], options)).map(failure => failure.manifest)).toEqual([brave]);
		expect((await Bun.file(chrome).json()).allowed_origins).toEqual([`chrome-extension://${id}/`]);
	});

	// Root ignores directory permissions, so the unwritable location cannot be staged.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"registers the other browsers when one browser's location cannot be written, and fails only when none can",
		async () => {
			const options = {
				platform: "darwin" as const,
				home: home.path(),
				dir: home.join(".omp/browser-relay"),
				command: [process.execPath],
			};
			const support = home.join("Library/Application Support");
			const brave = path.join(support, "BraveSoftware");
			const lockedSupport = home.join("locked/Library/Application Support");
			await fs.mkdir(brave, { recursive: true });
			await fs.mkdir(lockedSupport, { recursive: true });
			await fs.chmod(brave, 0o500);
			await fs.chmod(lockedSupport, 0o500);
			try {
				const { manifests, failures } = await writeRelayNativeHost([], options);
				const braveManifest = path.join(brave, "Brave-Browser/NativeMessagingHosts", MANIFEST);
				expect(failures.map(failure => failure.manifest)).toEqual([braveManifest]);
				expect(manifests).toContain(path.join(support, "Google/Chrome/NativeMessagingHosts", MANIFEST));
				expect(await Bun.file(path.join(support, "Google/Chrome/NativeMessagingHosts", MANIFEST)).exists()).toBe(
					true,
				);

				await expect(writeRelayNativeHost([], { ...options, home: home.join("locked") })).rejects.toMatchObject({
					code: "EACCES",
				});
			} finally {
				await fs.chmod(brave, 0o700);
				await fs.chmod(lockedSupport, 0o700);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"execs a source launcher with quoted arguments and discards Chrome's transport arguments, even after losing its execute bit",
		async () => {
			const dir = home.join("relay");
			const source = home.join("omp's launcher.ts");
			await Bun.write(source, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
			const options = { platform: "linux" as const, home: home.path(), dir, command: [process.execPath, source] };
			await writeRelayNativeHost([], options);
			// A startup refresh leaves the launcher's mode; an explicit install repairs one Chrome can no longer run.
			const file = path.join(dir, "native-host");
			await fs.chmod(file, 0o600);
			await refreshRelayNativeHost([], options);
			expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
			await writeRelayNativeHost([], options);
			const launcher = Bun.spawn([path.join(dir, "native-host"), "chrome-extension://unused/"], { stdout: "pipe" });
			expect(await new Response(launcher.stdout).json()).toEqual(["browser-relay", "native-host"]);
			expect(await launcher.exited).toBe(0);
		},
	);

	it.skipIf(process.platform === "win32")(
		"hands the installing omp's path variables to a host Chrome starts without them, even after a bare-env refresh",
		async () => {
			const dir = home.join("relay");
			const source = home.join("print-env.ts");
			await Bun.write(
				source,
				"process.stdout.write(JSON.stringify({ natives: process.env.PI_NATIVES_DIR ?? null, data: process.env.XDG_DATA_HOME ?? null, config: process.env.PI_CONFIG_DIR ?? null }));\n",
			);
			const options = { platform: "linux" as const, home: home.path(), dir, command: [process.execPath, source] };
			// Chrome's environment: none of the shell profile's variables.
			const runHost = async () => {
				const host = Bun.spawn([path.join(dir, "native-host")], {
					cwd: home.path(),
					env: { HOME: home.path(), PATH: process.env.PATH },
					stdout: "pipe",
				});
				const printed = await new Response(host.stdout).json();
				expect(await host.exited).toBe(0);
				return printed;
			};
			const natives = home.join("omp's natives");
			await writeRelayNativeHost([], { ...options, env: { PI_NATIVES_DIR: natives, XDG_DATA_HOME: "/xdg/data" } });
			expect(await runHost()).toEqual({ natives, data: "/xdg/data", config: null });
			// A startup refresh from an omp without the profile keeps them; one that sets a value updates it.
			await refreshRelayNativeHost([], { ...options, env: {} });
			await refreshRelayNativeHost([], { ...options, env: { PI_CONFIG_DIR: ".omp-work", XDG_DATA_HOME: "/xdg/2" } });
			expect(await runHost()).toEqual({ natives, data: "/xdg/2", config: ".omp-work" });
			// An explicit install writes exactly the installing environment, so unsetting a variable takes effect.
			await writeRelayNativeHost([], { ...options, env: {} });
			expect(await runHost()).toEqual({ natives: null, data: null, config: null });
		},
	);

	it.skipIf(process.platform === "win32")(
		"names the stable launcher omp was started through, not the versioned install that upgrades prune",
		async () => {
			const keg = home.join("Cellar", "omp", "1.0", "bin", "omp");
			const launcher = home.join("bin", "omp");
			for (const file of [keg, launcher]) {
				await Bun.write(file, "#!/bin/sh\n");
				await fs.chmod(file, 0o755);
			}
			const execPath = Object.getOwnPropertyDescriptor(process, "execPath");
			const argv0 = Object.getOwnPropertyDescriptor(process, "argv0");
			Object.defineProperty(process, "execPath", { value: keg, configurable: true, writable: true });
			Object.defineProperty(process, "argv0", { value: launcher, configurable: true, writable: true });
			const compiled = spyOn(utils, "isCompiledBinary").mockReturnValue(true);
			try {
				const dir = home.join("relay");
				await writeRelayNativeHost([], { platform: "linux", home: home.path(), dir });
				const text = await Bun.file(path.join(dir, "native-host")).text();
				expect(text).toContain(`'${launcher}'`);
				expect(text).not.toContain(keg);
			} finally {
				compiled.mockRestore();
				if (execPath) Object.defineProperty(process, "execPath", execPath);
				if (argv0) Object.defineProperty(process, "argv0", argv0);
			}
		},
	);
});

it.skipIf(process.platform === "win32")(
	"invokes the verified new executable to sync and does not fail the update on a nonzero sync exit",
	async () => {
		const launcher = home.join("new omp launcher");
		await Bun.write(launcher, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\nexit 7\n');
		await fs.chmod(launcher, 0o700);
		await syncRelayAfterVerifiedUpdate(launcher);
		expect(await Bun.file(`${launcher}.args`).text()).toBe("browser-relay\nsync\n");
	},
);
