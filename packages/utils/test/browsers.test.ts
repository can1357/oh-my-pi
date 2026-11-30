import { afterEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { encodeArchive } from "../src/ar";
import {
	BrowserPlatform,
	computeExecutablePath,
	detectBrowserPlatform,
	getDownloadUrl,
	install,
} from "../src/browsers";

const BUILD_ID = "123.0.6312.58";
const ROOTS: string[] = [];

async function makeRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-browsers-test-"));
	ROOTS.push(root);
	return root;
}

const SERVERS: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const chrome = Bun.file(path.join(import.meta.dir, "fixtures/browsers/synthetic-chrome.zip"));
const executable = "#!/bin/sh\necho synthetic chrome\n";

async function installer(fetch: () => Response | Promise<Response>) {
	const cacheDir = await makeRoot();
	const server = Bun.serve({ port: 0, fetch });
	SERVERS.push(server);
	return { platform: BrowserPlatform.LINUX, buildId: BUILD_ID, cacheDir, baseUrl: String(server.url) };
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const server of SERVERS.splice(0)) server.stop(true);
	for (const root of ROOTS.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const macApp = "Google Chrome for Testing";
const macExecutable = path.join(`${macApp}.app`, "Contents", "MacOS", macApp);
test.each([
	[BrowserPlatform.LINUX, "linux64", "chrome"],
	[BrowserPlatform.MAC, "mac-x64", macExecutable],
	[BrowserPlatform.MAC_ARM, "mac-arm64", macExecutable],
	[BrowserPlatform.WIN32, "win32", "chrome.exe"],
	[BrowserPlatform.WIN64, "win64", "chrome.exe"],
] as const)("uses the Chrome-for-Testing archive and executable layout for %s", (platform, archive, binary) => {
	const url = `https://storage.googleapis.com/chrome-for-testing-public/${BUILD_ID}/${archive}/chrome-${archive}.zip`;
	expect(String(getDownloadUrl(platform, BUILD_ID))).toBe(url);
	expect(computeExecutablePath({ platform, buildId: BUILD_ID, cacheDir: "/cache" })).toBe(
		path.join("/cache", "chrome", `${platform}-${BUILD_ID}`, `chrome-${archive}`, binary),
	);
});

test("Chrome-for-Testing rejects linux/arm64 before producing archive or cache paths", async () => {
	const unsupported = "Chrome for Testing does not provide linux/arm64 builds";
	expect(() => getDownloadUrl(BrowserPlatform.LINUX_ARM, BUILD_ID)).toThrow(unsupported);
	expect(() =>
		computeExecutablePath({ platform: BrowserPlatform.LINUX_ARM, buildId: BUILD_ID, cacheDir: "/cache" }),
	).toThrow(unsupported);
	await expect(
		install({
			platform: BrowserPlatform.LINUX_ARM,
			buildId: BUILD_ID,
			cacheDir: "/cache",
			baseUrl: "http://127.0.0.1:1",
		}),
	).rejects.toThrow(unsupported);
});

test("install streams and extracts stored, deflated, nested, executable, and symlink entries", async () => {
	const options = await installer(() => new Response(chrome));
	const progress: Array<{ downloadedBytes: number; totalBytes: number }> = [];
	const installed = await install({ ...options, downloadProgressCallback: update => progress.push(update) });
	const nested = path.join(installed.path, "chrome-linux64/nested/data.txt");
	expect(await Bun.file(installed.executablePath).text()).toBe(executable);
	expect(await Bun.file(nested).text()).toBe("nested fixture\n");
	if (process.platform !== "win32") {
		expect((await fs.stat(installed.executablePath)).mode & 0o777).toBe(0o755);
		expect((await fs.stat(nested)).mode & 0o777).toBe(0o640);
	}
	expect(await fs.readlink(path.join(installed.path, "chrome-linux64/chrome-link"))).toBe("chrome");
	expect(progress.at(-1)).toEqual({ downloadedBytes: chrome.size, totalBytes: chrome.size });
});

test("install extracts an executable above the default 64 MiB member cap (#9534)", async () => {
	const size = 64 * 1024 * 1024 + 1;
	const zip = await encodeArchive("zip", [["chrome-linux64/chrome", new Uint8Array(size)]]);
	const installed = await install(await installer(() => new Response(new Blob([zip]))));
	expect(Bun.file(installed.executablePath).size).toBe(size);
});

test("install rejects archive traversal", async () => {
	const archive = Bun.file(path.join(import.meta.dir, "fixtures/browsers/traversal.zip"));
	const options = await installer(() => new Response(archive));
	await expect(install(options)).rejects.toThrow("did not contain its expected executable");
	expect(await fs.readdir(options.cacheDir)).not.toContain("escaped.txt");
});

test("concurrent installs download once without replacing the winner's browser", async () => {
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let requests = 0;
	const options = await installer(async () => {
		requests++;
		requested.resolve();
		await release.promise;
		return new Response(chrome);
	});
	const results = Promise.all([install(options), install(options)]);
	await requested.promise;
	release.resolve();
	for (const result of await results) expect(await Bun.file(result.executablePath).text()).toBe(executable);
	expect(requests).toBe(1);
});

test("a timed-out download releases its lock and partial archive so installation can be retried", async () => {
	const progressed = Promise.withResolvers<void>();
	const deadline = new AbortController();
	let stall = true;
	const options = await installer(() =>
		stall
			? new Response(
					new ReadableStream({
						// Flush beyond the HTTP server's small-chunk buffer before stalling.
						start: controller => controller.enqueue(new Uint8Array(64 * 1024)),
					}),
				)
			: new Response(chrome),
	);
	const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	const pending = install({ ...options, downloadProgressCallback: () => progressed.resolve() });
	await progressed.promise;
	deadline.abort(new DOMException("Download deadline elapsed", "TimeoutError"));
	await expect(pending).rejects.toThrow();
	expect((await fs.readdir(options.cacheDir)).filter(name => name.startsWith(".browser-"))).toEqual([]);
	timeout.mockRestore();
	stall = false;
	const installed = await install(options);
	expect(await Bun.file(installed.executablePath).text()).toBe(executable);
});

const networkTest = process.env.OMP_TEST_BROWSER_INSTALL ? test : test.skip;
networkTest(
	"network: downloads and installs the pinned Chrome-for-Testing build",
	async () => {
		const root = await makeRoot();
		const platform = detectBrowserPlatform();
		if (!platform) throw new Error("Network browser test requires a supported platform");
		const installed = await install({ platform, buildId: BUILD_ID, cacheDir: root });
		expect((await fs.stat(installed.executablePath)).isFile()).toBe(true);
	},
	300_000,
);
