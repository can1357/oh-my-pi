import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { CLAUDE_TRACE_DEBUG_CERT, CLAUDE_TRACE_DEBUG_KEY } from "@oh-my-pi/pi-coding-agent/cli/claude-trace-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { DownloadManager } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	buildHeadlessLaunchArgs,
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	removeUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { resolveInitScriptSources } from "@oh-my-pi/pi-coding-agent/tools/browser/open-options";
import { getTab, releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { Browser, Page } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];

async function tempDir(prefix = "omp-browser-download-test-"): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(directory);
	return directory;
}

function browserHost(settings: Record<string, unknown> = {}) {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
	};
	const prelude = createBrowserPrelude(session);
	const invoke = (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, { session, toolCallId: `browser-open-options-${crypto.randomUUID()}`, signal });
	const run = async (name: string, code: string) => returnedValue(await invoke({ action: "run", name, code }));
	const call = async (name: string, method: string, ...args: unknown[]) =>
		returnedValue(await invoke({ action: "call", name, chain: [{ method, args }] }));
	const open = async (parameters: Record<string, unknown>) => {
		const result = await invoke({ action: "open", ...parameters });
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};
	return { invoke, run, call, open };
}

function returnedValue(result: { details?: unknown }): unknown {
	return result.details && typeof result.details === "object" ? Reflect.get(result.details, "value") : undefined;
}

function failOnce(method: "rename" | "copyFile" | "unlink", code: string) {
	spyOn(nodeFs.promises, method).mockImplementationOnce(async () => {
		throw Object.assign(new Error(code), { code });
	});
}

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("browser open options CDP helpers", () => {
	const platform = process.platform;
	afterEach(() => {
		mock.restore();
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
	});

	it("builds launch switches: file access always, certificate errors on request, off-screen only for Windows headless", () => {
		const vp = { width: 800, height: 600 };
		const insecure = buildHeadlessLaunchArgs(vp, { insecure: true });
		expect(insecure).toEqual(
			expect.arrayContaining(["--hide-scrollbars", "--ignore-certificate-errors", "--allow-file-access-from-files"]),
		);
		const plain = buildHeadlessLaunchArgs(vp);
		expect(plain).toContain("--allow-file-access-from-files");
		if (!process.env.PUPPETEER_PROXY_IGNORE_CERT_ERRORS) expect(plain).not.toContain("--ignore-certificate-errors");
		const offscreen = "--window-position=-10000,-10000";
		expect(buildHeadlessLaunchArgs(vp, { headless: true, platform: "win32" })).toContain(offscreen);
		for (const [headless, os] of [
			[false, "win32"],
			[true, "linux"],
			[true, "darwin"],
		] as const) {
			expect(buildHeadlessLaunchArgs(vp, { headless, platform: os })).not.toContain(offscreen);
		}
	});

	it("rejects insecure and a downloads folder on the relay before opening a tab", async () => {
		// No relay listens here, so an option refused only after connecting fails differently, and no test reaches a real one.
		const port = await findFreeCdpPort();
		const { invoke } = browserHost({ "browser.relayUrl": `http://127.0.0.1:${port}` });
		for (const option of [{ insecure: true }, { downloads: "relay-downloads" }]) {
			const name = `relay-option-${crypto.randomUUID()}`;
			const error = await rejectionOf(invoke({ action: "open", name, app: "relay", ...option }));
			expect(error).toBeInstanceOf(ToolError);
			expect(error).toMatchObject({
				message: expect.stringContaining(
					"downloads" in option ? "cannot choose where Chrome saves downloads" : "Security domain",
				),
			});
			expect(getTab(name)).toBeUndefined();
		}
	});

	it("loads existing init-script files and preserves inline source", async () => {
		const directory = await tempDir("omp-browser-init-test-");
		await Bun.write(path.join(directory, "init.js"), "globalThis.fromFile = true;");
		expect(await resolveInitScriptSources(["init.js", "globalThis.inline = true;"], directory)).toEqual([
			"globalThis.fromFile = true;",
			"globalThis.inline = true;",
		]);
	});

	async function fakeDownloads(
		send: (method: string, params: unknown) => Promise<unknown> = async () => undefined,
		perTab = true,
	) {
		const directory = await tempDir();
		const elsewhere = await tempDir();
		const listeners = new Map<string, (event: unknown) => void>();
		const session = {
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: () => undefined,
			send,
			detach: async () => undefined,
		};
		const browser = { target: () => ({ createCDPSession: async () => session }) } as unknown as Browser;
		const page = { frames: () => [{ _id: "frame" }], browserContext: () => ({}) } as unknown as Page;
		const downloads = new DownloadManager(browser, page, "tab", { perTab, pageEvents: false });
		const complete = async (
			guid: unknown,
			filePath: string | undefined,
			suggestedFilename: unknown = "../../report.txt",
		) => {
			await downloads.enable(directory);
			const waiting = downloads.wait();
			await downloads.arming;
			const started = { guid, url: "https://example.com/", suggestedFilename, frameId: "frame" };
			listeners.get("Browser.downloadWillBegin")!(started);
			listeners.get("Browser.downloadProgress")!({ guid, state: "completed", receivedBytes: 5, filePath });
			return (await waiting).path;
		};
		/** A file Chromium saved under a UUID download GUID. */
		const guidFile = async (content = "bytes") => {
			const guid = crypto.randomUUID();
			const saved = path.join(elsewhere, guid);
			await Bun.write(saved, content);
			return { guid, saved };
		};
		return { directory, elsewhere, downloads, complete, guidFile, report: path.join(directory, "report.txt") };
	}

	it("moves only a file saved under its download GUID, under the last segment of the suggested name", async () => {
		const { elsewhere, complete, guidFile, report } = await fakeDownloads();
		const unrelated = path.join(elsewhere, "notes.txt");
		await Bun.write(unrelated, "notes");
		expect(await complete(crypto.randomUUID(), unrelated)).toBe(unrelated);
		expect(await Bun.file(unrelated).text()).toBe("notes");

		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it("leaves a non-UUID-named file and a UUID-named symlink in place", async () => {
		const { elsewhere, complete, report } = await fakeDownloads();
		const key = path.join(elsewhere, "id_ed25519");
		await Bun.write(key, "private key");
		expect(await complete("id_ed25519", key)).toBe(key);
		expect(await Bun.file(key).text()).toBe("private key");

		const guid = crypto.randomUUID();
		const link = path.join(elsewhere, guid);
		await fs.symlink(key, link);
		expect(await complete(guid, link)).toBe(link);
		expect(await fs.readlink(link)).toBe(key);
		expect(await Bun.file(report).exists()).toBe(false);
	});

	it("leaves a directory named by a UUID GUID in place and fails the wait, since no file was saved", async () => {
		const { elsewhere, complete, report } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const folder = path.join(elsewhere, guid);
		await Bun.write(path.join(folder, "notes.txt"), "notes");

		const error = await rejectionOf(complete(guid, folder));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(`no file is at ${folder} on this machine`);
		expect(await Bun.file(path.join(folder, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(report).exists()).toBe(false);
	});

	// The wait gives Chromium's rename into place about a second before it fails.
	it("fails the wait on a completed download whose file is not on this machine, as a remote browser's is", async () => {
		const { directory, elsewhere, downloads, complete } = await fakeDownloads(async () => undefined, false);
		const remote = path.join(elsewhere, "report.txt");
		const error = await rejectionOf(complete(crypto.randomUUID(), remote));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(`no file is at ${remote} on this machine`);
		expect(downloads.list()).toEqual([]);
		expect(await fs.readdir(directory)).toEqual([]);
	});

	it("keeps a directory named like the download when the rename takes the Windows replacement path", async () => {
		const { complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		await Bun.write(path.join(report, "notes.txt"), "notes");
		failOnce("rename", "EPERM");
		expect(await complete(guid, saved)).toBe(saved);
		expect(await Bun.file(path.join(report, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("publishes under the suggested name after a transient Windows share lock", async () => {
		const { complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile("download bytes");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		failOnce("rename", "EBUSY");
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("download bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it.each([
		{ failing: "copyFile", code: "EIO", published: false, content: "earlier report" },
		{ failing: "unlink", code: "EACCES", published: true, content: "bytes" },
	] as const)("cross-device move whose $failing fails", async ({ failing, code, published, content }) => {
		const { directory, complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		await Bun.write(report, "earlier report");
		failOnce("rename", "EXDEV");
		failOnce(failing, code);
		expect(await complete(guid, saved)).toBe(published ? report : saved);
		expect(await Bun.file(report).text()).toBe(content);
		expect(await fs.readdir(directory)).toEqual(["report.txt"]);
	});

	it("keeps real file names and leaves files in place in a browser the user drives", async () => {
		const behaviors: unknown[] = [];
		const { elsewhere, complete } = await fakeDownloads(async (method, params) => {
			if (method === "Browser.setDownloadBehavior") behaviors.push(params);
		}, false);
		const saved = path.join(elsewhere, "report.txt");
		await Bun.write(saved, "bytes");

		expect(await complete(crypto.randomUUID(), saved)).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("bytes");
		expect(behaviors.length).toBeGreaterThan(0);
		for (const params of behaviors) expect(params).toMatchObject({ behavior: "allow" });
	});

	it("reports a download whose suggested name is not a string where Chromium saved it", async () => {
		const { complete, guidFile } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved, null)).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("rejects the wait when a completed download cannot be read", async () => {
		const { complete } = await fakeDownloads();
		const error = await rejectionOf(complete(42, undefined));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toStartWith("Download failed: https://example.com/");
	});

	it("rejects a wait whose signal is already aborted without leaving the enable failure unhandled", async () => {
		const { downloads } = await fakeDownloads(async () => {
			throw new Error("setDownloadBehavior failed");
		});
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		expect(await rejectionOf(downloads.wait(controller.signal))).toBe(controller.signal.reason);
		// A second enable runs the same steps, so an enable the wait started has failed by now, inside this test, where
		// Bun fails it if nothing handled the rejection.
		expect(await rejectionOf(downloads.enable())).toBeInstanceOf(Error);
	});

	it("rejects a wait aborted while downloads are being enabled with the caller's reason", async () => {
		const enabling = Promise.withResolvers<void>();
		const { downloads } = await fakeDownloads(() => enabling.promise);
		const controller = new AbortController();
		const waiting = rejectionOf(downloads.wait(controller.signal));
		const reason = new Error("cancelled");
		controller.abort(reason);
		expect(await waiting).toBe(reason);
		enabling.resolve();
	});

	/** A relay tab's downloads: page events on each frame's session, and `OMP.downloadPath` answered by `savedPath`. */
	function fakePageDownloads(savedPath: (guid: string) => Promise<unknown>) {
		const fakeSession = () => {
			const listeners = new Map<string, (event: unknown) => void>();
			return {
				listeners,
				on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
				off: (event: string) => listeners.delete(event),
				send: (_method: string, params: { guid: string }) => savedPath(params.guid),
			};
		};
		const main = { _id: "main", client: fakeSession() };
		const frame = { _id: "frame", client: fakeSession() };
		const frames = [main, frame];
		const pageListeners = new Map<string, () => void>();
		const page = {
			frames: () => frames,
			mainFrame: () => main,
			on: (event: string, listener: () => void) => pageListeners.set(event, listener),
			off: (event: string) => pageListeners.delete(event),
		} as unknown as Page;
		const downloads = new DownloadManager({} as Browser, page, "tab", { perTab: false, pageEvents: true });
		const emit = (event: string, params: object) => main.client.listeners.get(`Page.${event}`)!(params);
		const begin = (guid: string) =>
			emit("downloadWillBegin", {
				guid,
				url: `https://example.com/${guid}.csv`,
				suggestedFilename: guid,
				frameId: "main",
			});
		return { downloads, frame, frames, pageListeners, emit, begin };
	}

	it("fails the next wait on a relay download whose saved file was not found before any wait", async () => {
		const asked = Promise.withResolvers<void>();
		const { downloads, emit, begin } = fakePageDownloads(async () => {
			asked.resolve();
			throw new Error("the omp relay extension in this browser predates download tracking");
		});
		await downloads.start();
		begin("r");
		emit("downloadProgress", { guid: "r", state: "completed", receivedBytes: 5 });
		await asked.promise;
		// Let the lookup's rejection settle before anything waits.
		await Bun.sleep(0);
		const error = await rejectionOf(downloads.wait());
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain("predates download tracking");
		expect(downloads.list()).toEqual([]);
	});

	it("gives waiters relay downloads in the order they ended while a lookup is still out", async () => {
		const saved = path.join(await tempDir("omp-relay-order-"), "a.csv");
		await Bun.write(saved, "a");
		const lookup = Promise.withResolvers<unknown>();
		const { downloads, emit, begin } = fakePageDownloads(() => lookup.promise);
		await downloads.start();
		const first = downloads.wait();
		const second = rejectionOf(downloads.wait());
		begin("a");
		begin("b");
		emit("downloadProgress", { guid: "a", state: "completed", receivedBytes: 1 });
		emit("downloadProgress", { guid: "b", state: "canceled", receivedBytes: 0 });
		lookup.resolve({ filePath: saved });
		expect((await first).path).toBe(saved);
		expect(String(await second)).toContain("Download canceled: https://example.com/b.csv");
	});

	it("stops hearing a relay frame's session once the frame detaches", async () => {
		const { downloads, frame, frames, pageListeners } = fakePageDownloads(async () => ({}));
		await downloads.start();
		expect([...frame.client.listeners.keys()]).toEqual(["Page.downloadWillBegin", "Page.downloadProgress"]);
		frames.pop();
		pageListeners.get("framedetached")!();
		expect(frame.client.listeners.size).toBe(0);
		await downloads.close();
		expect(pageListeners.size).toBe(0);
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser open options", () => {
	const servers: Array<{ stop(force?: boolean): void }> = [];
	afterEach(() => {
		mock.restore();
		for (const server of servers.splice(0)) server.stop(true);
	});

	function serve(fetch: (url: URL, request: Request) => Response | Promise<Response>) {
		const server = Bun.serve({ port: 0, fetch: request => fetch(new URL(request.url), request) });
		servers.push(server);
		return server;
	}
	const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
	const payload = new TextEncoder().encode("download payload\n");
	const attachment = (body: string | Uint8Array = payload) =>
		new Response(body, {
			headers: {
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="fixture.bin"',
			},
		});
	const LINK = '<a id="download" href="/file">download</a>';
	/** Run code that clicks `#download` (in `doc`) while waiting for the download, returning the download. */
	const clickDownload = (timeout: number, beforeClick = "", doc = "document") =>
		[
			`const pending = tab.waitForDownload({ timeout: ${timeout} });`,
			beforeClick,
			`await tab.evaluate(() => ${doc}.querySelector('#download').click());`,
			"return await pending;",
		].join("\n");

	it("applies open and runtime init scripts across navigations", async () => {
		const { run, call, open } = browserHost();
		const name = `init-${crypto.randomUUID()}`;
		await open({
			name,
			url: "data:text/html,<title>first</title>",
			init_scripts: ["globalThis.__omp_init = (globalThis.__omp_init || 0) + 1"],
		});
		const after = (title: string, global: string) =>
			run(
				name,
				`await tab.goto('data:text/html,<title>${title}</title>'); return await tab.evaluate(() => globalThis.${global});`,
			);
		expect(await run(name, "return await tab.evaluate(() => globalThis.__omp_init);")).toBe(1);
		expect(await after("second", "__omp_init")).toBe(1);
		const added = (await call(name, "addInitScript", "globalThis.__omp_runtime = 42")) as { id: string };
		expect(typeof added.id).toBe("string");
		expect(await after("third", "__omp_runtime")).toBe(42);
		expect(await call(name, "initScripts")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: added.id, source: expect.stringContaining("__omp_runtime") }),
			]),
		);
		await call(name, "removeInitScript", added.id);
		expect(await after("fourth", "__omp_runtime")).toBeUndefined();
	});

	it("overrides navigator and request user agents", async () => {
		const seen = Promise.withResolvers<string>();
		const server = serve((_url, request) => {
			seen.resolve(request.headers.get("user-agent") ?? "");
			return html("<title>ua</title>");
		});
		const { run, open } = browserHost();
		const name = `ua-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, user_agent: "omp-open-options/1.0" });
		expect(await run(name, "return await tab.evaluate(() => navigator.userAgent);")).toBe("omp-open-options/1.0");
		expect(await seen.promise).toBe("omp-open-options/1.0");
	});

	it("accepts an untrusted certificate for the tab's lifetime, across a worker recycle, and checks it again once the tab closes", async () => {
		const serveUntrusted = () => {
			const server = Bun.serve({
				port: 0,
				tls: { cert: CLAUDE_TRACE_DEBUG_CERT, key: CLAUDE_TRACE_DEBUG_KEY },
				fetch: () => html("<title>untrusted</title>"),
			});
			servers.push(server);
			return server;
		};
		const server = serveUntrusted();
		// Fresh origins after the recycle and after close: Chromium reuses an accepted connection to an origin.
		const recycled = serveUntrusted();
		const later = serveUntrusted();
		// Launched without --ignore-certificate-errors and attached over an app CDP URL, as the shared
		// browser is: only the tab's CDP override can accept the certificate.
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
		try {
			const [page] = await browser.pages();
			if (!page) throw new Error("Expected the launched browser to expose a page");
			const { invoke, run, open } = browserHost();
			const name = `tls-${crypto.randomUUID()}`;
			await open({ name, url: server.url.href, app: `http://${new URL(wsEndpoint).host}`, insecure: true });
			expect(await run(name, "await tab.reload(); return await tab.title();")).toBe("untrusted");
			const opened = getTab(name);
			const worker = opened?.backend === "worker" ? opened.worker : undefined;
			// A worker that exits on its own is recycled: the tab is reattached to a new worker on the same page. The
			// rejection's stack never touches the run's source, so the run guard leaves it to end the worker.
			const endWorker = `const err = new Error("library-internal");
err.stack = "Error: library-internal\\n    at #onFileChooser (puppeteer/Page.js:1:1)";
Promise.reject(err);
await Promise.withResolvers().promise;`;
			expect(await rejectionOf(run(name, endWorker))).toMatchObject({
				message: expect.stringContaining("the tab is being reattached"),
			});
			const tab = getTab(name);
			if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
			expect(await tab.workerRecovery).toBe(true);
			expect(tab.worker).not.toBe(worker);
			expect(
				await run(name, `await tab.goto(${JSON.stringify(recycled.url.href)}); return await tab.title();`),
			).toBe("untrusted");
			await invoke({ action: "close", name });
			// The borrowed page outlives the tab; its certificate checks come back with the override released.
			expect(await rejectionOf(page.goto(later.url.href))).toMatchObject({
				message: expect.stringContaining("net::ERR_CERT_AUTHORITY_INVALID"),
			});
		} finally {
			await closeLaunchedBrowser({ browser, userDataDir });
			if (userDataDir) await removeUserDataDir(userDataDir);
		}
	}, 30_000);

	it("reports an open on one line, naming the page only when it is not the requested URL", async () => {
		const server = serve((url, request) => {
			if (url.pathname === "/moved") {
				return Response.redirect(new URL("/landed?token=s3cret#frag", request.url).href, 302);
			}
			return html(`<title>${url.pathname === "/landed" ? "Landed" : "Requested page"}</title>`);
		});
		const { open } = browserHost();
		const name = `one-line-${crypto.randomUUID()}`;

		const opened = await open({ name, url: server.url.origin });
		expect(opened).toMatch(new RegExp(`^Opened tab "${name}" on [^\\n]+, titled "Requested page"$`));
		expect(opened).not.toContain(", at http");

		const landed = new URL("/landed", server.url).href;
		const reused = await open({ name, url: new URL("/moved", server.url).href });
		expect(reused).toBe(reused.split("\n")[0]);
		expect(reused).toStartWith(`Reused tab "${name}" on `);
		expect(reused).toEndWith(`, at ${landed}, titled "Landed"`);
		expect(reused).not.toContain("s3cret");
		expect(await open({ name })).toEndWith(`, at ${landed}, titled "Landed"`);
	});

	it("closes the tab its open created when the navigation fails outright, but keeps a reused one", async () => {
		const refused = Bun.serve({ port: 0, fetch: () => new Response("") });
		const url = refused.url.href;
		refused.stop(true);
		const { invoke, open } = browserHost();
		const tabNames = async () =>
			(returnedValue(await invoke({ action: "tabs" })) as Array<{ name: string }>).map(tab => tab.name);
		const name = `refused-${crypto.randomUUID()}`;
		const keptNote = `browser.tab(${JSON.stringify(name)})`;

		const fresh = await rejectionOf(open({ name, url }));
		expect(fresh).toMatchObject({ message: expect.stringContaining("net::ERR_CONNECTION_REFUSED") });
		expect(fresh).not.toMatchObject({ message: expect.stringContaining(keptNote) });
		expect(getTab(name)).toBeUndefined();
		expect(await tabNames()).not.toContain(name);

		await open({ name, url: "data:text/html,<title>kept</title>" });
		expect(await rejectionOf(open({ name, url }))).toMatchObject({ message: expect.stringContaining(keptNote) });
		expect(getTab(name)?.state).toBe("alive");
		expect(await tabNames()).toContain(name);
	});

	it("closes the tab its open created when the open is cancelled during navigation", async () => {
		const requested = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const server = serve(async () => {
			requested.resolve();
			// Held until after the cancel, so the navigation is still pending then.
			await answer.promise;
			return html("<title>late</title>");
		});
		const { invoke, open } = browserHost();
		const name = `cancelled-${crypto.randomUUID()}`;
		const controller = new AbortController();
		const opening = rejectionOf(invoke({ action: "open", name, url: server.url.href }, controller.signal));
		await requested.promise;
		const cancelled = getTab(name);
		expect(cancelled?.state).toBe("alive");
		controller.abort();
		expect(await opening).toBeInstanceOf(ToolAbortError);
		// A cancelled run may only unwind once the pending document answers.
		answer.resolve();
		// Opens of one name run in order, so this one starts after the
		// cancelled open finished unwinding, and finds no tab to reuse.
		expect(await open({ name })).toMatch(/^Opened tab [^\n]+, at about:blank$/);
		expect(getTab(name)).not.toBe(cancelled);
	}, 20_000);

	it("saves each tab's downloads into its own downloads directory, also after another tab closes", async () => {
		let served = 0;
		const gateReached = Promise.withResolvers<void>();
		const gateOpened = Promise.withResolvers<void>();
		const server = serve(async url => {
			const tab = url.searchParams.get("tab");
			if (url.pathname === "/gate") {
				gateReached.resolve();
				await gateOpened.promise;
				return new Response("open");
			}
			if (url.pathname === "/file") return attachment(`tab ${tab}, download ${++served}\n`);
			return html(`<a id="download" href="/file?tab=${tab}">download</a>`);
		});
		const first = await tempDir();
		const second = await tempDir();
		try {
			const { invoke, run, open } = browserHost();
			const download = async (name: string, beforeClick = "") =>
				(await run(name, clickDownload(5000, beforeClick))) as { path: string };
			const expectSaved = async (name: string, dir: string, content: string, beforeClick?: string) => {
				expect((await download(name, beforeClick)).path).toBe(path.join(dir, "fixture.bin"));
				expect(await Bun.file(path.join(dir, "fixture.bin")).text()).toBe(content);
			};
			const firstTab = `download-${crypto.randomUUID()}`;
			const secondTab = `download-${crypto.randomUUID()}`;
			await open({ name: firstTab, url: `${server.url.href}?tab=first`, downloads: first });

			// `tab.title()` waits until the first tab's wait has pointed the browser's download folder at its own; the
			// second tab then opens and points it at its own before the first tab's download starts.
			const gate = JSON.stringify(`${server.url.href}gate`);
			const firstDownload = expectSaved(
				firstTab,
				first,
				"tab first, download 1\n",
				`await tab.title(); await fetch(${gate});`,
			);
			await gateReached.promise;
			await open({ name: secondTab, url: `${server.url.href}?tab=second`, downloads: second });
			gateOpened.resolve();
			await firstDownload;
			expect(await fs.readdir(second)).toEqual([]);

			await expectSaved(secondTab, second, "tab second, download 2\n");
			await invoke({ action: "close", name: secondTab });
			await expectSaved(firstTab, first, "tab first, download 3\n");
		} finally {
			gateOpened.resolve();
		}
	}, 20_000);

	it("saves a download started inside the tab's iframe into the tab's downloads directory", async () => {
		const server = serve(url => {
			if (url.pathname === "/file") return attachment();
			return html(url.pathname === "/frame" ? LINK : '<iframe src="/frame"></iframe>');
		});
		const directory = await tempDir();
		const { run, open } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, wait_until: "load", downloads: directory });
		const download = (await run(
			name,
			clickDownload(3000, "", "document.querySelector('iframe').contentDocument"),
		)) as { path: string };
		expect(download.path).toBe(path.join(directory, "fixture.bin"));
		expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
	});

	it("waits for a completed download and records it, with or without a downloads directory", async () => {
		const server = serve(url => (url.pathname === "/file" ? attachment() : html(LINK)));
		const directory = await tempDir();
		const { run, call, open } = browserHost();
		type Download = { path: string; suggestedFilename: string; url: string; bytes: number };

		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, downloads: directory });
		const download = (await run(name, clickDownload(5000))) as Download;
		expect(download).toEqual({
			...download,
			path: path.join(directory, "fixture.bin"),
			suggestedFilename: "fixture.bin",
			url: `${server.url.href}file`,
			bytes: payload.byteLength,
		});
		expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
		expect(await call(name, "downloads")).toEqual([download]);

		// A download started right after waitForDownload on a tab opened without a downloads directory.
		const bare = `download-${crypto.randomUUID()}`;
		await open({ name: bare, url: server.url.href });
		const tracked = (await run(bare, clickDownload(3000))) as Download;
		tempDirs.push(path.dirname(tracked.path));
		expect(path.dirname(tracked.path)).toStartWith(path.join(os.tmpdir(), "omp-downloads-"));
		expect(tracked.bytes).toBe(payload.byteLength);
		expect(new Uint8Array(await Bun.file(tracked.path).arrayBuffer())).toEqual(payload);
	});

	it("answers a click beside a direct waitForDownload with a run that downloads the file", async () => {
		const { invoke, run, call, open } = browserHost();
		const name = `download-busy-${crypto.randomUUID()}`;
		const link = '<a id="export" href="data:text/plain,export payload" download="export.txt">export</a>';
		await open({ name, url: `data:text/html,${encodeURIComponent(link)}` });
		const tab = getTab(name);
		if (!tab) throw new Error("Expected the opened tab");
		// The wait holds the tab a few host awaits after its call starts.
		const holding = Promise.withResolvers<void>();
		const register = tab.pending.set.bind(tab.pending);
		const registered = spyOn(tab.pending, "set").mockImplementation((id, pending) => {
			holding.resolve();
			return register(id, pending);
		});
		const stopWaiting = new AbortController();
		const waiting = invoke(
			{ action: "call", name, chain: [{ method: "waitForDownload", args: [] }] },
			stopWaiting.signal,
		).catch(() => undefined);
		await holding.promise;
		registered.mockRestore();
		const refused = await rejectionOf(call(name, "click", "#export"));
		stopWaiting.abort();
		await waiting;
		// The refusal's own run, as an agent would paste it.
		const code = /tab\.run\("(.+)"\)$/.exec(refused instanceof Error ? refused.message : "")?.[1];
		if (!code) throw new Error(`Expected a tab.run to paste in: ${String(refused)}`);
		const download = (await run(name, code)) as { path: string };
		tempDirs.push(path.dirname(download.path));
		expect(await Bun.file(download.path).text()).toBe("export payload");
	});
});
