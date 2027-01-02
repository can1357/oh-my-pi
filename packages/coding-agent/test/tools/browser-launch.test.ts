import { describe, expect, it, onTestFinished } from "bun:test";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findFreeCdpPort, gracefulKillTreeOnce } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import {
	chromiumExecutableProbeForTest,
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	loadPuppeteer,
	removeUserDataDir,
	resolveSharedBrowserLaunchSpec,
	stealthIgnoreDefaultArgs,
	systemChromiumCandidatesForTest,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { BrowserPlatform, computeExecutablePath, detectBrowserPlatform } from "@oh-my-pi/pi-utils/browsers";
import { APP_NAME } from "@oh-my-pi/pi-utils/dirs";
import type { Browser } from "puppeteer-core";
import { PUPPETEER_REVISIONS } from "puppeteer-core/internal/revisions.js";
import { chromiumAvailable } from "./chromium-probe";

const EXECUTABLE_PROBE = path.resolve(import.meta.dir, "../fixtures/browser-executable-probe.ts");
const HEADLESS_OWNER = path.resolve(import.meta.dir, "../fixtures/headless-browser-owner.ts");
/** What the owner fixture prints about the browser it launched. */
type OwnerReport = { wsEndpoint: string; userDataDir: string; pid?: number };
const CHROMIUM_AVAILABLE = await chromiumAvailable();

// Inherited profile and cache overrides would bypass the child's seeded Chromium cache.
function probeEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key in env) {
		if (key.startsWith("XDG_") || key.startsWith("PUPPETEER_")) delete env[key];
	}
	// PI_TEST_RUNTIME (set by the CI runner) would make the probe skip the cache updates these tests observe.
	for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_TEST_RUNTIME"]) {
		delete env[key];
	}
	return env;
}

const AUTOMATION_FLAG = "--enable-automation";

const EDGE_EXECUTABLE_PATHS = [
	"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
	"/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
	"/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary",
	"/usr/bin/microsoft-edge-stable",
] as const;

const CHROME_EXECUTABLE_PATHS = [
	"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/usr/bin/chromium",
] as const;

describe("browser launch stealth defaults", () => {
	it.each([
		...EDGE_EXECUTABLE_PATHS.map(executable => ({ executable, automates: true })),
		...CHROME_EXECUTABLE_PATHS.map(executable => ({ executable, automates: false })),
	])("resolves automation defaults for $executable", ({ executable, automates }) => {
		const ignored = stealthIgnoreDefaultArgs(executable);
		expect(ignored.includes(AUTOMATION_FLAG)).toBe(!automates);
		if (automates) expect(ignored).toContain("--disable-extensions");
	});
});

describe("shared browser launch", () => {
	it("suppresses the broker-owned blank startup window and caps the kept profile's page caches", async () => {
		const previousExecutable = process.env.PUPPETEER_EXECUTABLE_PATH;
		process.env.PUPPETEER_EXECUTABLE_PATH = "/test/chrome";
		try {
			const launch = await resolveSharedBrowserLaunchSpec({
				headless: true,
				userDataDir: "/test/profile",
			});

			expect(launch?.args).toContain("--no-startup-window");
			expect(launch?.args.includes("--disk-cache-size=104857600")).toBe(process.platform !== "win32");
		} finally {
			if (previousExecutable === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
			else process.env.PUPPETEER_EXECUTABLE_PATH = previousExecutable;
		}
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("process-local headless launch", () => {
	// SIGKILL and process groups are POSIX semantics; Windows never detached Chromium.
	it.skipIf(process.platform === "win32")(
		"exits with the process that launched it, even when that process is SIGKILLed",
		async () => {
			const owner = Bun.spawn([process.execPath, HEADLESS_OWNER], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			const started: { observer?: Browser; report?: OwnerReport } = {};
			// Runs when the case times out too: a Chrome that survived its owner is the failure under test.
			onTestFinished(async () => {
				owner.kill("SIGKILL");
				await owner.exited;
				started.observer?.disconnect();
				if (started.report?.pid !== undefined) await gracefulKillTreeOnce(started.report.pid);
				if (started.report) await removeUserDataDir(started.report.userDataDir);
			});
			const first = await readJsonl<OwnerReport>(owner.stdout).next();
			if (first.done) throw new Error("The owner exited before reporting its browser");
			const launched = first.value;
			started.report = launched;
			const puppeteer = await loadPuppeteer();
			const observer = await puppeteer.connect({ browserWSEndpoint: launched.wsEndpoint });
			started.observer = observer;
			const disconnected = Promise.withResolvers<void>();
			observer.once("disconnected", () => disconnected.resolve());
			owner.stdin.write("kill\n");
			await owner.stdin.flush();
			await owner.exited;
			expect(owner.signalCode).toBe("SIGKILL");
			// Chromium closing its DevTools socket is it exiting; a survivor keeps this pending.
			await disconnected.promise;
			expect(observer.connected).toBe(false);
		},
		30_000,
	);

	it("leaves no profile folder when the process that launched it exits with the browser open", async () => {
		const owner = Bun.spawn([process.execPath, HEADLESS_OWNER], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
		onTestFinished(() => owner.kill("SIGKILL"));
		const first = await readJsonl<OwnerReport>(owner.stdout).next();
		if (first.done) throw new Error("The owner exited before reporting its browser");
		const { userDataDir } = first.value;
		onTestFinished(() => removeUserDataDir(userDataDir));
		expect(fs.existsSync(userDataDir)).toBe(true);
		owner.stdin.write("exit\n");
		await owner.stdin.flush();
		expect(await owner.exited).toBe(0);
		expect(fs.existsSync(userDataDir)).toBe(false);
	}, 30_000);

	it("serves the tab-worker endpoint on a debugging port the caller picked", async () => {
		const port = await findFreeCdpPort();
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({
			headless: true,
			args: [`--remote-debugging-port=${port}`],
		});
		try {
			expect(new URL(wsEndpoint).port).toBe(String(port));
			const puppeteer = await loadPuppeteer();
			const worker = await puppeteer.connect({ browserWSEndpoint: wsEndpoint });
			expect(await worker.version()).toBe(await browser.version());
			worker.disconnect();
		} finally {
			await closeLaunchedBrowser({ browser, userDataDir });
		}
		expect(fs.existsSync(userDataDir!)).toBe(false);
	}, 30_000);
});

const UNGOOGLED_CHROMIUM_FLATPAK_ID = "io.github.ungoogled_software.ungoogled_chromium";

describe("system Chromium candidates", () => {
	const linuxCandidates = (which: (name: string) => string | undefined = () => undefined) =>
		systemChromiumCandidatesForTest("linux", "/home/test", which);

	it("offers Ungoogled Chromium executables on Linux", () => {
		const candidates = linuxCandidates();

		expect(candidates).toContain("/usr/bin/ungoogled-chromium");
		expect(candidates).toContain("/usr/bin/ungoogled-chromium-browser");
		expect(candidates).toContain(`/var/lib/flatpak/exports/bin/${UNGOOGLED_CHROMIUM_FLATPAK_ID}`);
		expect(candidates).toContain(
			path.join("/home/test", ".local/share/flatpak/exports/bin", UNGOOGLED_CHROMIUM_FLATPAK_ID),
		);
	});

	it("keeps the previously supported Linux executables", () => {
		const candidates = linuxCandidates();

		for (const executablePath of [
			"/usr/bin/google-chrome-stable",
			"/usr/bin/google-chrome",
			"/usr/bin/chromium",
			"/usr/bin/chromium-browser",
			"/snap/bin/chromium",
			"/var/lib/flatpak/exports/bin/com.google.Chrome",
			"/var/lib/flatpak/exports/bin/org.chromium.Chromium",
		]) {
			expect(candidates).toContain(executablePath);
		}
	});

	it("ranks PATH-resolved Ungoogled Chromium below stock builds", () => {
		const ungoogledPath = "/custom/bin/ungoogled-chromium";
		const candidates = linuxCandidates(name => (name === "ungoogled-chromium" ? ungoogledPath : undefined));
		const ungoogled = candidates.indexOf(ungoogledPath);

		for (const executablePath of [
			"/usr/bin/google-chrome-stable",
			"/usr/bin/chromium",
			"/snap/bin/chromium",
			"/var/lib/flatpak/exports/bin/org.chromium.Chromium",
		]) {
			expect(ungoogled).toBeGreaterThan(candidates.indexOf(executablePath));
		}
	});

	it("does not add Ungoogled Chromium candidates on macOS or Windows", () => {
		for (const platform of ["darwin", "win32"] as const) {
			const candidates = systemChromiumCandidatesForTest(platform, "/home/test", () => "/custom/ungoogled");
			expect(candidates.some(candidate => candidate.toLowerCase().includes("ungoogled"))).toBeFalse();
		}
	});
});

function runExecutableProbe(env: Record<string, string | undefined>): string {
	const result = Bun.spawnSync([process.execPath, EXECUTABLE_PROBE], { env, stdout: "pipe", stderr: "pipe" });
	expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
	return new TextDecoder().decode(result.stdout);
}

async function seedChromeForTesting(dir: TempDir, platform: BrowserPlatform) {
	const env = {
		...probeEnv(),
		HOME: dir.join("home"),
		XDG_CACHE_HOME: dir.join("cache"),
		XDG_DATA_HOME: dir.join("data"),
		XDG_STATE_HOME: dir.join("state"),
	};
	for (const xdg of [env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME]) {
		fs.mkdirSync(path.join(xdg, APP_NAME), { recursive: true });
	}
	const executable = computeExecutablePath({
		buildId: PUPPETEER_REVISIONS.chrome,
		cacheDir: path.join(env.XDG_CACHE_HOME, APP_NAME, "puppeteer"),
		platform,
	});
	await Bun.write(executable, "#!/bin/sh\necho 'Chrome for Testing'\n");
	fs.chmodSync(executable, 0o755);
	return { env, executable };
}

describe("browser executable selection", () => {
	it.skipIf(process.platform !== "linux")(
		"rejects executable wrappers that are not Chromium-family browsers",
		async () => {
			const tempDir = TempDir.createSync("browser-probe-");
			try {
				const wrapper = path.join(tempDir.path(), "google-chrome");
				const chromium = path.join(tempDir.path(), "chromium");
				const nonExecutable = path.join(tempDir.path(), "not-executable");
				await Bun.write(wrapper, "#!/bin/sh\necho browser bridge\n");
				await Bun.write(chromium, "#!/bin/sh\necho Chromium 123.0\n");
				await Bun.write(nonExecutable, "#!/bin/sh\necho Chromium 123.0\n");
				fs.chmodSync(wrapper, 0o755);
				fs.chmodSync(chromium, 0o755);
				fs.chmodSync(nonExecutable, 0o644);

				await expect(chromiumExecutableProbeForTest(wrapper)).resolves.toBe(false);
				await expect(chromiumExecutableProbeForTest(chromium)).resolves.toBe(true);
				await expect(chromiumExecutableProbeForTest(nonExecutable)).resolves.toBe(false);
			} finally {
				await tempDir.remove();
			}
		},
	);

	it("does not launch the candidate to probe its version off Linux (#8445)", async () => {
		for (const platform of ["win32", "darwin"] as const) {
			const tempDir = TempDir.createSync(`browser-probe-${platform}-`);
			try {
				const marker = path.join(tempDir.path(), "gui-launched");
				const fakeChrome = path.join(tempDir.path(), "chrome.exe");
				// A GUI browser handoff: executing it has a side effect (this marker)
				// but prints nothing a console version probe would accept.
				await Bun.write(fakeChrome, `#!/bin/sh\ntouch "${marker}"\necho "activating existing window"\n`);
				fs.chmodSync(fakeChrome, 0o755);

				const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
				Object.defineProperty(process, "platform", { value: platform, configurable: true });
				try {
					await expect(chromiumExecutableProbeForTest(fakeChrome)).resolves.toBe(true);
				} finally {
					if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
				}

				expect(fs.existsSync(marker)).toBe(false);
			} finally {
				await tempDir.remove();
			}
		}
	});

	it("honors PUPPETEER_EXECUTABLE_PATH before a detected Windows system Chrome", async () => {
		const tempDir = TempDir.createSync("browser-executable-");
		try {
			const override = path.join(tempDir.path(), "chrome-headless-shell.exe");
			const systemChrome = path.join(tempDir.path(), "Google\\Chrome\\Application\\chrome.exe");
			await Bun.write(override, "override");
			await Bun.write(systemChrome, "system");

			expect(
				runExecutableProbe({
					...probeEnv(),
					OMP_BROWSER_PROBE_PLATFORM: "win32",
					ProgramFiles: tempDir.path(),
					"ProgramFiles(x86)": tempDir.join("missing-x86"),
					LOCALAPPDATA: tempDir.join("missing-local"),
					PUPPETEER_EXECUTABLE_PATH: override,
				}),
			).toBe(override);
		} finally {
			await tempDir.remove();
		}
	});

	// XDG_CACHE_HOME does not relocate the Puppeteer cache on Windows.
	it.skipIf(process.platform === "win32")(
		"prefers Chrome for Testing over system Chrome on macOS (#8673)",
		async () => {
			const dir = TempDir.createSync("browser-macos-cft-");
			try {
				const platform = os.arch() === "arm64" ? BrowserPlatform.MAC_ARM : BrowserPlatform.MAC;
				const { env, executable } = await seedChromeForTesting(dir, platform);
				const system = path.join(env.HOME, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
				await Bun.write(system, "#!/bin/sh\necho 'Google Chrome 151'\n");
				fs.chmodSync(system, 0o755);
				expect(
					runExecutableProbe({ ...env, OMP_BROWSER_PROBE_PLATFORM: "darwin", PUPPETEER_EXECUTABLE_PATH: "" }),
				).toBe(executable);
			} finally {
				await dir.remove();
			}
		},
	);

	// XDG_CACHE_HOME does not relocate the Puppeteer cache on Windows.
	it.skipIf(process.platform === "win32")(
		"keeps the installed Chrome for Testing for the session and takes up a newer Stable in the next one",
		async () => {
			const dir = TempDir.createSync("browser-cft-update-");
			try {
				const platform = os.arch() === "arm64" ? BrowserPlatform.MAC_ARM : BrowserPlatform.MAC;
				const { env, executable: pinned } = await seedChromeForTesting(dir, platform);
				const update = computeExecutablePath({
					buildId: "999.0.0.0",
					cacheDir: path.join(env.XDG_CACHE_HOME, APP_NAME, "puppeteer"),
					platform,
				});
				const probe = (awaitInstall?: string) =>
					runExecutableProbe({
						...env,
						OMP_BROWSER_PROBE_PLATFORM: "darwin",
						OMP_BROWSER_PROBE_STABLE: "999.0.0.0",
						OMP_BROWSER_PROBE_INSTALLS: "1",
						OMP_BROWSER_PROBE_AWAIT_INSTALL: awaitInstall,
						PUPPETEER_EXECUTABLE_PATH: "",
					});
				expect(probe("1")).toBe(pinned);
				expect(fs.existsSync(update)).toBeTrue();
				expect(probe()).toBe(update);
				expect(fs.existsSync(pinned)).toBeFalse();
			} finally {
				await dir.remove();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"resolves the replacement when another session deleted the build this one resolved",
		async () => {
			const dir = TempDir.createSync("browser-cft-replaced-");
			try {
				const platform = os.arch() === "arm64" ? BrowserPlatform.MAC_ARM : BrowserPlatform.MAC;
				const { env } = await seedChromeForTesting(dir, platform);
				const replacement = computeExecutablePath({
					buildId: "999.0.0.0",
					cacheDir: path.join(env.XDG_CACHE_HOME, APP_NAME, "puppeteer"),
					platform,
				});
				expect(
					runExecutableProbe({
						...env,
						OMP_BROWSER_PROBE_PLATFORM: "darwin",
						OMP_BROWSER_PROBE_REPLACE: "999.0.0.0",
						PUPPETEER_EXECUTABLE_PATH: "",
					}),
				).toBe(replacement);
			} finally {
				await dir.remove();
			}
		},
	);

	it.skipIf(process.platform === "win32")("installs the current Stable on first use", async () => {
		const dir = TempDir.createSync("browser-cft-first-");
		try {
			const platform = os.arch() === "arm64" ? BrowserPlatform.MAC_ARM : BrowserPlatform.MAC;
			const { env } = await seedChromeForTesting(dir, platform);
			const cacheDir = path.join(env.XDG_CACHE_HOME, APP_NAME, "puppeteer");
			fs.rmSync(path.join(cacheDir, "chrome"), { recursive: true });
			const stable = computeExecutablePath({ buildId: "999.0.0.0", cacheDir, platform });
			expect(
				runExecutableProbe({
					...env,
					OMP_BROWSER_PROBE_PLATFORM: "darwin",
					OMP_BROWSER_PROBE_STABLE: "999.0.0.0",
					OMP_BROWSER_PROBE_INSTALLS: "1",
					PUPPETEER_EXECUTABLE_PATH: "",
				}),
			).toBe(stable);
		} finally {
			await dir.remove();
		}
	});

	// Fixed system paths would be found before the emulated empty PATH; Windows cannot run the sh stand-in.
	it.skipIf(
		process.platform === "win32" ||
			systemChromiumCandidatesForTest("linux", "/nonexistent", () => undefined).some(p => fs.existsSync(p)),
	)("uses a PATH Chromium on linux/arm64 and fails without one instead of downloading", async () => {
		const dir = TempDir.createSync("browser-linux-arm64-");
		try {
			const bin = dir.join("bin");
			fs.mkdirSync(bin);
			const env = {
				...probeEnv(),
				HOME: dir.join("home"),
				PATH: bin,
				XDG_CACHE_HOME: dir.join("cache"),
				OMP_BROWSER_PROBE_PLATFORM: "linux-arm64",
			};
			const missing = Bun.spawnSync([process.execPath, EXECUTABLE_PROBE], { env, stdout: "pipe", stderr: "pipe" });
			const stderr = new TextDecoder().decode(missing.stderr);
			expect(missing.exitCode).not.toBe(0);
			expect(stderr).toContain("Chrome for Testing ships no linux/arm64 build");
			expect(stderr).toContain("apt-get install chromium");
			expect(stderr).not.toContain("must not download");

			const chromium = path.join(bin, "chromium");
			await Bun.write(chromium, "#!/bin/sh\necho 'Chromium 140.0.7339.80'\n");
			fs.chmodSync(chromium, 0o755);
			expect(runExecutableProbe(env)).toBe(chromium);
		} finally {
			await dir.remove();
		}
	});

	it.skipIf(process.platform === "win32")(
		"uses Chrome for Testing, not Edge, for sign-in windows (#16141)",
		async () => {
			const dir = TempDir.createSync("browser-signin-edge-");
			try {
				const platform = detectBrowserPlatform();
				if (!platform) throw new Error("Expected a Chrome for Testing platform");
				const { env, executable } = await seedChromeForTesting(dir, platform);
				const edge = EDGE_EXECUTABLE_PATHS[0];
				const probe = (purpose: string) =>
					runExecutableProbe({
						...env,
						PUPPETEER_EXECUTABLE_PATH: edge,
						OMP_BROWSER_PROBE_PURPOSE: purpose,
					});
				expect(probe("sign-in")).toBe(executable);
				expect(probe("browser")).toBe(edge);
			} finally {
				await dir.remove();
			}
		},
	);
});
