import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getPuppeteerDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as browsers from "@oh-my-pi/pi-utils/browsers";
import {
	ensureChromiumExecutable,
	ensureSignInChromiumExecutable,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { asGlobalFetch } from "../helpers/fetch-mock";

// Launch policy reads `process.platform`; Chrome-for-Testing platform detection reads `os.platform()`, which Bun does
// not derive from the `process.platform` override. Pin both so the child resolves the emulated host's paths.
const platform = process.env.OMP_BROWSER_PROBE_PLATFORM;
if (platform === "darwin" || platform === "win32") {
	Object.defineProperty(process, "platform", { value: platform });
	spyOn(os, "platform").mockReturnValue(platform);
} else if (platform === "linux-arm64") {
	Object.defineProperty(process, "platform", { value: "linux" });
	spyOn(os, "platform").mockReturnValue("linux");
	spyOn(os, "arch").mockReturnValue("arm64");
} else if (platform) {
	throw new Error(`Unsupported OMP_BROWSER_PROBE_PLATFORM: ${platform}`);
}

// The parent seeds every executable the probe may select. Resolving anything else would start a
// Chrome for Testing download, which stalls the probe on the network; fail it instead, or with
// OMP_BROWSER_PROBE_INSTALLS set, install a stand-in executable.
const installed = Promise.withResolvers<void>();
spyOn(browsers, "install").mockImplementation(async options => {
	if (!process.env.OMP_BROWSER_PROBE_INSTALLS) {
		throw new Error(`browser-executable-probe must not download a browser (cacheDir ${options.cacheDir})`);
	}
	const executablePath = browsers.computeExecutablePath(options);
	await Bun.write(executablePath, "#!/bin/sh\necho 'Chrome for Testing'\n");
	fs.chmodSync(executablePath, 0o755);
	installed.resolve();
	const platform = options.platform ?? browsers.detectBrowserPlatform()!;
	return { buildId: options.buildId, platform, path: path.dirname(executablePath), executablePath };
});

// The Chrome for Testing release feed: the version in OMP_BROWSER_PROBE_STABLE, or unreachable.
const stable = process.env.OMP_BROWSER_PROBE_STABLE;
spyOn(globalThis, "fetch").mockImplementation(
	asGlobalFetch(async () => {
		if (!stable) throw new Error("browser-executable-probe is offline");
		return Response.json({ channels: { Stable: { channel: "Stable", version: stable } } });
	}),
);

const resolve = () =>
	process.env.OMP_BROWSER_PROBE_PURPOSE === "sign-in" ? ensureSignInChromiumExecutable() : ensureChromiumExecutable();
let executable = await resolve();
// OMP_BROWSER_PROBE_REPLACE=<build>: another session installs <build> and deletes the one this session resolved.
const replacement = process.env.OMP_BROWSER_PROBE_REPLACE;
if (replacement && executable) {
	const next = browsers.computeExecutablePath({ buildId: replacement, cacheDir: getPuppeteerDir() });
	await Bun.write(next, "#!/bin/sh\necho 'Chrome for Testing'\n");
	fs.chmodSync(next, 0o755);
	fs.rmSync(path.dirname(executable), { recursive: true });
	executable = await resolve();
}
process.stdout.write(executable ?? "");
// A background update must land before the next probe; wait for it rather than for this process to drain.
if (process.env.OMP_BROWSER_PROBE_AWAIT_INSTALL) {
	await withTimeout(installed.promise, 10_000, "browser-executable-probe: no background install started");
}
