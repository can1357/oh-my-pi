import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findFreeCdpPort, waitForCdp } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { type ChildProcess, errorMessage, ptree } from "@oh-my-pi/pi-utils";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";

/**
 * Report why the probe found no usable Chromium, and return `false`. A skipped suite records nothing else, so
 * without this line a log cannot tell a host where Chrome cannot run from a probe that failed for another reason.
 */
function unavailable(reason: string): false {
	process.stderr.write(`chromium probe: unavailable: ${reason.replace(/\r?\n/g, " ")}\n`);
	return false;
}

/**
 * Whether the Chromium puppeteer resolves can actually execute on this host.
 * CI runners without Chrome's system libraries (libnspr4 & co.) hold the
 * downloaded binary but cannot exec it. A wrapper can also print a version
 * without starting Chrome, so Linux requires a live headless CDP endpoint.
 */
async function chromiumCanLaunch(): Promise<boolean> {
	try {
		const executable = await ensureChromiumExecutable();
		if (!executable) return unavailable("no Chromium executable resolved");
		// Only Linux runs the exec probe. Elsewhere the resolved candidate is a
		// GUI application path, and running it is the hazard
		// `isChromiumExecutable()` already refuses for the same reason (#8445): a
		// GUI `chrome.exe --version` prints nothing to a detached stdout and does
		// not exit, so this spawnSync never returns and every importing suite
		// hangs during module evaluation. Check the file instead, so a stale
		// PUPPETEER_EXECUTABLE_PATH — which `ensureChromiumExecutable()` hands
		// back unvalidated — still skips the suites rather than failing them at
		// launch.
		if (process.platform !== "linux") return (await fs.stat(executable)).isFile();
		return await chromiumCdpAvailable(executable);
	} catch (error) {
		return unavailable(errorMessage(error));
	}
}

/**
 * Whether a disposable headless launch of `executable` can run on this host. Only evidence that it cannot
 * skips the browser suites: the spawn fails, or Chrome exits before its CDP endpoint answers (code 127 for a
 * missing libnspr4, or a wrapper that prints a version without starting Chrome). An exit ends the wait at once:
 * polling on would let a concurrent test server that grabs the freed port answer `/json/version` with 200 and
 * pass the probe falsely.
 *
 * A wait that runs out while the launched browser is still running is no such evidence: a loaded host starts
 * Chrome slowly, and skipping then would read as a pass. It counts as available, so the suites run and fail
 * for real if the browser is broken.
 */
export async function chromiumCdpAvailable(executable: string, timeoutMs = 5000): Promise<boolean> {
	const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-chromium-probe-"));
	let child: ChildProcess | undefined;
	try {
		const port = await findFreeCdpPort();
		child = ptree.spawn(
			[
				executable,
				"--headless=new",
				"--no-sandbox",
				"--no-first-run",
				"--no-default-browser-check",
				`--user-data-dir=${userDataDir}`,
				`--remote-debugging-port=${port}`,
				"about:blank",
			],
			{ stdin: "ignore", detached: true, subreaper: true },
		);
		const exited = new AbortController();
		child.exited.then(
			() => exited.abort(),
			() => exited.abort(),
		);
		try {
			await waitForCdp(`http://127.0.0.1:${port}`, timeoutMs, exited.signal);
		} catch {
			// The wait ends on Chrome's exit or on running out; only the exit says Chrome cannot run here.
			if (!exited.signal.aborted && child.exitCode === null) return true;
			const code = child.exitCode === null ? "a signal" : `code ${child.exitCode}`;
			return unavailable(`${executable} exited (${code}) before its CDP endpoint answered`);
		}
		return true;
	} catch (error) {
		return unavailable(`the launch of ${executable} failed: ${errorMessage(error)}`);
	} finally {
		if (child) {
			child.kill(undefined, -1);
			await child.wait({ allowAbort: true, allowNonZero: true });
		}
		await fs.rm(userDataDir, { recursive: true, force: true });
	}
}

let probe: Promise<boolean> | undefined;

/**
 * Gate for tests that launch a real Chromium:
 *
 *     const CHROMIUM_AVAILABLE = await chromiumAvailable();
 *     describe.skipIf(!CHROMIUM_AVAILABLE)(…);
 *
 * The result is a promise rather than an awaited `export const`. A module whose
 * exports are initialized by top-level await hands the test runner a binding
 * that is still in its temporal dead zone when a second test file in the same
 * process imports it, and that file dies during registration with "Cannot
 * access 'CHROMIUM_AVAILABLE' before initialization". Awaiting in the importer
 * makes the wait part of that file's own evaluation, which the runner does
 * sequence. The probe runs once per process.
 */
export function chromiumAvailable(): Promise<boolean> {
	probe ??= chromiumCanLaunch();
	return probe;
}

let visibleProbe: Promise<boolean> | undefined;

/**
 * Gate for tests that launch a *headful* Chromium (`headless: false`).
 *
 * `chromiumAvailable()` checks a headless launch on Linux, which needs no
 * display and cannot gate a headful launch. On a
 * GH-hosted ubuntu runner there is no X server and no xvfb in the workflow,
 * so `puppeteer.launch({ headless: false })` throws "Missing X server or
 * $DISPLAY" and the suite fails rather than skipping. Require a display on
 * Linux; macOS and Windows launch headful without one.
 *
 * Same promise-not-awaited-const shape as `chromiumAvailable()`, for the same
 * temporal-dead-zone reason.
 */
export function visibleBrowserAvailable(): Promise<boolean> {
	visibleProbe ??= (async () => {
		if (!(await chromiumAvailable())) return false;
		if (process.platform !== "linux") return true;
		return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
	})();
	return visibleProbe;
}
