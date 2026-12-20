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
import {
	DownloadManager,
	fetchFileFromPage,
	responseFilename,
} from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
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
import { SYMLINKS_USABLE } from "../helpers/symlink-support";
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
					"downloads" in option ? "cannot point a tab's downloads at a folder" : "Security domain",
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
		const target = { createCDPSession: async () => session };
		const browser = { target: () => target } as unknown as Browser;
		const page = {
			frames: () => [{ _id: "frame" }],
			browserContext: () => ({}),
			off: () => undefined,
		} as unknown as Page;
		const downloads = new DownloadManager(browser, page, "tab", { perTab, relay: false, notice: () => true });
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
		return {
			directory,
			elsewhere,
			downloads,
			complete,
			guidFile,
			report: path.join(directory, "report.txt"),
			target,
			session,
		};
	}

	it("names a fetched file after its Content-Disposition, else its URL, as a plain file name", () => {
		expect(responseFilename(`attachment; filename*=UTF-8''hesap%20hareketleri.xls; filename="x.xls"`, "")).toBe(
			"hesap hareketleri.xls",
		);
		expect(responseFilename('inline; filename="ekstre \\"mart\\".pdf"', "")).toBe('ekstre "mart".pdf');
		expect(responseFilename("attachment; filename=../../etc/passwd", "")).toBe("passwd");
		expect(responseFilename(null, "https://bank.example/files/statement%201.pdf?id=3")).toBe("statement 1.pdf");
		expect(responseFilename("attachment", "https://bank.example/")).toBe("download");
	});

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
		expect(await rejectionOf(downloads.wait({ signal: controller.signal }))).toBe(controller.signal.reason);
		// A second enable runs the same steps, so an enable the wait started has failed by now, inside this test, where
		// Bun fails it if nothing handled the rejection.
		expect(await rejectionOf(downloads.enable())).toBeInstanceOf(Error);
	});

	it("rejects a wait aborted while downloads are being enabled with the caller's reason", async () => {
		const enabling = Promise.withResolvers<void>();
		const { downloads } = await fakeDownloads(() => enabling.promise);
		const controller = new AbortController();
		const waiting = rejectionOf(downloads.wait({ signal: controller.signal }));
		const reason = new Error("cancelled");
		controller.abort(reason);
		expect(await waiting).toBe(reason);
		enabling.resolve();
	});

	it("detaches a CDP session that arrives after the tab closed without enabling downloads", async () => {
		const { downloads, directory, target, session } = await fakeDownloads();
		const requested = Promise.withResolvers<void>();
		const created = Promise.withResolvers<typeof session>();
		spyOn(target, "createCDPSession").mockImplementation(() => {
			requested.resolve();
			return created.promise;
		});
		const detached = spyOn(session, "detach");
		const sent = spyOn(session, "send");
		const enabling = rejectionOf(downloads.enable(directory));
		await requested.promise;
		await downloads.close();
		created.resolve(session);
		expect(await enabling).toBeInstanceOf(ToolError);
		expect(detached).toHaveBeenCalledTimes(1);
		expect(sent).not.toHaveBeenCalled();
	});

	/**
	 * A relay tab's downloads: the relay's root-session `OMP.*` events for tab `PAGEx.1`, and its answer to each
	 * `OMP.*` command from `answer`.
	 */
	function fakeRelayDownloads(
		answer: (method: string, params: Record<string, unknown>) => unknown = method =>
			method === "OMP.downloadReserved" ? { reserved: false } : {},
	) {
		const listeners = new Map<string, (event: unknown) => void>();
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const notices: string[] = [];
		const connection = {
			send: async (method: string, params: Record<string, unknown>) => {
				sent.push({ method, params });
				return answer(method, params);
			},
			createSession: () => undefined,
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: (event: string) => listeners.delete(event),
		};
		const page = {
			frames: () => [{ url: () => "https://bank.example/statements" }],
			mainFrame: () => undefined,
			on: () => undefined,
			off: () => undefined,
		} as unknown as Page;
		const browser = { _connection: connection } as unknown as Browser;
		const downloads = new DownloadManager(browser, page, "PAGEx.1", {
			perTab: false,
			relay: true,
			notice: text => {
				notices.push(text);
				return true;
			},
		});
		const item = (overrides: Record<string, unknown>) => ({
			id: 7,
			url: "https://bank.example/export?id=1",
			finalUrl: "https://bank.example/export?id=1",
			referrer: "https://bank.example/statements",
			filename: "",
			mime: "text/csv",
			totalBytes: 8,
			fileSize: -1,
			bytesReceived: 0,
			state: "in_progress",
			danger: "safe",
			startTime: "2026-12-03T10:00:00.000Z",
			...overrides,
		});
		const emit = (download: Record<string, unknown>, targetId = "PAGEx.1") =>
			listeners.get("OMP.download")!({ targetId, download });
		return { downloads, sent, notices, listeners, item, emit };
	}

	it("lists one PDF when a live completion is replayed on the first idle arm", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const saved = path.join(await tempDir("omp-relay-item-"), "statement.pdf");
		const pdf = item({ state: "complete", filename: saved, mime: "application/pdf" });
		emit(pdf);
		emit(pdf);
		const done = await downloads.wait();
		expect(done).toMatchObject({ path: saved, mimeType: "application/pdf", state: "complete" });
		expect(downloads.list()).toEqual([done]);
		await downloads.close();
	});

	it("resolves a relay wait with Chrome's download item and lists it, from the relay's events alone", async () => {
		const saved = path.join(await tempDir("omp-relay-item-"), "statement.csv");
		await Bun.write(saved, "a,b\n1,2\n");
		const { downloads, sent, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait();
		await downloads.arming;
		// Listening from the start, the tab first asks for what came while no worker drove it; the wait then arms it.
		expect(sent[0]).toMatchObject({ method: "OMP.armDownloads", params: { targetId: "PAGEx.1", armed: false } });
		expect(sent[1]).toMatchObject({
			method: "OMP.armDownloads",
			params: { targetId: "PAGEx.1", armed: true, wait: true, frames: ["https://bank.example/statements"] },
		});
		emit(item({}));
		emit(
			item({
				filename: saved,
				suggestedFilename: "statement.csv",
				state: "complete",
				bytesReceived: 8,
				fileSize: 8,
			}),
		);
		const expected = {
			path: saved,
			suggestedFilename: "statement.csv",
			filename: "statement.csv",
			url: "https://bank.example/export?id=1",
			finalUrl: "https://bank.example/export?id=1",
			mimeType: "text/csv",
			bytes: 8,
			state: "complete" as const,
		};
		expect(await waiting).toEqual(expected);
		expect(downloads.list()).toEqual([expected]);
	});

	it("moves a relay download where the wait asked, after asking Chrome for its name", async () => {
		const chromeFolder = await tempDir("omp-relay-chrome-");
		const wanted = await tempDir("omp-relay-wanted-");
		const saved = path.join(chromeFolder, "march.csv");
		await Bun.write(saved, "data");
		const { downloads, sent, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait({ dir: wanted, filename: "march.csv" });
		await downloads.arming;
		expect(sent.at(-1)?.params).toMatchObject({ wait: true, uniqueFilename: "march.csv" });
		expect(sent.at(-1)?.params).not.toHaveProperty("filename");
		emit(item({ filename: saved, state: "complete", fileSize: 4 }));
		const download = await waiting;
		expect(download.path).toBe(path.join(wanted, "march.csv"));
		expect(await Bun.file(download.path).text()).toBe("data");
		expect(downloads.list()[0]?.path).toBe(download.path);
	});

	it("resolves a relay wait with an interrupted download and Chrome's reason, and lists it", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait();
		await downloads.arming;
		emit(item({ state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 3 }));
		const download = await waiting;
		expect(download).toMatchObject({ path: "", state: "interrupted", error: "NETWORK_FAILED", bytes: 3 });
		expect(downloads.list()).toEqual([download]);
	});

	it.each([false, true])(
		"returns a resumed file once, including a direct completion (progress: %s)",
		async progress => {
			const { downloads, emit, item } = fakeRelayDownloads();
			await downloads.start();
			const stopped = item({ state: "interrupted", bytesReceived: 3, error: "NETWORK_FAILED" });
			const saved = item({ state: "complete", filename: "/d/file.pdf", mime: "application/pdf", fileSize: 8 });
			emit(stopped);
			emit(stopped);
			if (progress) emit(item({ resumeCount: 1, bytesReceived: 3 }));
			emit(saved);
			emit(item({ bytesReceived: 5 }));
			emit(stopped);
			emit(saved);
			emit(item({ id: 8, state: "complete", filename: "/d/next.pdf" }));
			const first = await downloads.wait();
			const second = await downloads.wait();
			expect(second.path).toBe("/d/file.pdf");
			const next = await downloads.wait();
			expect(first).toMatchObject({ state: "interrupted", path: "", bytes: 3 });
			expect(second).toMatchObject({
				state: "complete",
				path: "/d/file.pdf",
				bytes: 8,
				mimeType: "application/pdf",
			});
			expect(next.path).toBe("/d/next.pdf");
			expect(downloads.list()).toEqual([first, second, next]);
			await downloads.close();
		},
	);

	it.each(["USER_CANCELED", "FILE_BLOCKED", "FILE_VIRUS_INFECTED", "FILE_SECURITY_CHECK_FAILED"])(
		"does not let a late completion consume the next wait after %s",
		async error => {
			const { downloads, emit, item } = fakeRelayDownloads();
			await downloads.start();
			emit(item({ state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 3 }));
			emit(item({ state: "interrupted", error }));
			emit(item({ resumeCount: 1 }));
			emit(item({ state: "complete", filename: "/d/old.pdf" }));
			emit(item({ id: 8, state: "complete", filename: "/d/next.pdf" }));
			expect((await downloads.wait()).state).toBe("interrupted");
			expect((await downloads.wait()).path).toBe("/d/next.pdf");
			expect(downloads.list()).toHaveLength(2);
			await downloads.close();
		},
	);

	it("ignores replayed progress and repeated interruptions until Chrome really resumes", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const progress = item({ bytesReceived: 2 });
		const stopped = item({ state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 3 });
		emit(progress);
		emit(stopped);
		emit(progress);
		expect(downloads.timeoutNote(0)).not.toContain("still running");
		emit(stopped);
		emit(item({ resumeCount: 1, bytesReceived: 3 }));
		expect(downloads.timeoutNote(0)).toContain("still running");
		const again = item({ state: "interrupted", error: "NETWORK_TIMEOUT", bytesReceived: 5, resumeCount: 1 });
		emit(again);
		emit(item({ resumeCount: 1, bytesReceived: 3 }));
		emit(again);
		emit(item({ resumeCount: 0, state: "complete", filename: "/d/late.pdf" }));
		// A second attempt can itself be interrupted before Chrome's first progress snapshot.
		emit(item({ resumeCount: 2, state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 6 }));
		emit(item({ id: 8, state: "complete", filename: "/d/next.pdf" }));
		expect((await downloads.wait()).bytes).toBe(3);
		expect((await downloads.wait()).bytes).toBe(5);
		expect((await downloads.wait()).bytes).toBe(6);
		expect((await downloads.wait()).path).toBe("/d/next.pdf");
		await downloads.close();
	});

	it.each(["abort", "finish"])("retires the requested name on %s while Chrome enables downloads", async outcome => {
		const gate = Promise.withResolvers<void>();
		const { downloads, emit, item, sent } = fakeRelayDownloads((_, params) => (params.wait ? gate.promise : {}));
		await downloads.start();
		const controller = new AbortController();
		downloads.setRunActive(true);
		const waiting = downloads.wait({ filename: "old.pdf", signal: controller.signal });
		if (outcome === "abort") {
			controller.abort();
			expect(await rejectionOf(waiting)).toBe(controller.signal.reason);
		} else {
			emit(item({ state: "interrupted", error: "NETWORK_FAILED" }));
			await Promise.resolve();
			expect(downloads.list()[0]?.state).toBe("interrupted");
		}
		expect(sent.at(-1)).toMatchObject({ method: "OMP.armDownloads", params: { armed: true } });
		expect(sent.at(-1)?.params).not.toHaveProperty("filename");
		expect(sent.at(-1)?.params).not.toHaveProperty("wait");
		gate.resolve();
		if (outcome === "finish") expect((await waiting).state).toBe("interrupted");
		await downloads.arming;
		await downloads.close();
	});

	it("retires the name and rejects the wait on close even if Chrome never finishes arming", async () => {
		const gate = Promise.withResolvers<void>();
		const { downloads, sent } = fakeRelayDownloads((_, params) => (params.wait ? gate.promise : {}));
		await downloads.start();
		downloads.setRunActive(true);
		const waiting = rejectionOf(downloads.wait({ filename: "abandoned.pdf" }));
		await downloads.close();
		try {
			expect(await Promise.race([waiting, Bun.sleep(0)])).toBeInstanceOf(ToolError);
			expect(sent.at(-1)?.params.armed).toBe(false);
			expect(sent.at(-1)?.params).not.toHaveProperty("filename");
			expect(await rejectionOf(downloads.wait())).toBeInstanceOf(ToolError);
		} finally {
			gate.resolve();
		}
	});

	it("allows an already delivered file to be claimed while Chrome blocks a wait for a new one", async () => {
		const gate = Promise.withResolvers<void>();
		const { downloads, emit, item } = fakeRelayDownloads(async (_, params) => {
			if (params.wait) await gate.promise;
			return { setting: { origin: "https://bank.example", setting: "block", changed: false } };
		});
		await downloads.start();
		const blocked = rejectionOf(downloads.wait({ filename: "next.pdf" }));
		emit(item({ state: "interrupted", error: "NETWORK_FAILED" }));
		await Promise.resolve();
		const buffered = downloads.wait();
		gate.resolve();
		expect(await blocked).toBeInstanceOf(ToolError);
		expect((await buffered).state).toBe("interrupted");
		await downloads.close();
	});

	it("does not grant download permission for a canceled wait or consume the ready file", async () => {
		const { downloads, sent, emit, item } = fakeRelayDownloads();
		await downloads.start();
		emit(item({ state: "interrupted", error: "NETWORK_FAILED" }));
		await Promise.resolve();
		const signal = AbortSignal.abort(new Error("canceled"));
		expect(await rejectionOf(downloads.wait({ signal }))).toBe(signal.reason);
		expect(sent.some(command => command.params.wait)).toBe(false);
		expect((await downloads.wait()).state).toBe("interrupted");
		await downloads.close();
	});

	it("arms the second named wait when two waits find just one ready download", async () => {
		const { downloads, sent, emit, item } = fakeRelayDownloads();
		await downloads.start();
		emit(item({ state: "interrupted", error: "NETWORK_FAILED" }));
		await Promise.resolve();
		const first = downloads.wait({ filename: "previous.pdf", signal: new AbortController().signal });
		const second = downloads.wait({ filename: "next.pdf" });
		await downloads.arming;
		expect(sent.at(-1)?.params).toMatchObject({ armed: true, wait: true, uniqueFilename: "next.pdf" });
		const saved = path.join(await tempDir(), "next.pdf");
		emit(item({ id: 8, filename: saved, state: "complete" }));
		expect((await first).state).toBe("interrupted");
		expect((await second).path).toBe(saved);
		await downloads.close();
	});

	it.each(["first", "second"])("aborting the %s shared wait preserves the surviving name", async which => {
		const gate = Promise.withResolvers<void>();
		const { downloads, emit, item, sent } = fakeRelayDownloads((_, params) => (params.wait ? gate.promise : {}));
		await downloads.start();
		const a = new AbortController();
		const b = new AbortController();
		const first = downloads.wait({ signal: a.signal, filename: "a.pdf" });
		const second = downloads.wait({ signal: b.signal, filename: "b.pdf" });
		const losing = which === "first" ? a : b;
		const rejected = rejectionOf(which === "first" ? first : second);
		losing.abort();
		expect(await rejected).toBe(losing.signal.reason);
		if (which === "second") expect(sent.at(-1)?.params.uniqueFilename).toBe("a.pdf");
		gate.resolve();
		await downloads.arming;
		const filename = which === "first" ? "b.pdf" : "a.pdf";
		const saved = path.join(await tempDir(), filename);
		expect(sent.at(-1)?.params.uniqueFilename).toBe(filename);
		emit(item({ state: "complete", filename: saved }));
		expect((await (which === "first" ? second : first)).path).toBe(saved);
		await downloads.close();
	});

	it("does not offer an in-flight download's filename again to a concurrent wait", async () => {
		const { downloads, sent, emit, item } = fakeRelayDownloads();
		await downloads.start();
		const dir = await tempDir();
		const a = path.join(dir, "first.pdf");
		const b = path.join(dir, "second.pdf");
		await Bun.write(a, "first");
		await Bun.write(b, "second");
		const first = downloads.wait({ filename: "first.pdf" });
		await downloads.arming;
		emit(item({ filename: a }));
		const second = downloads.wait({ filename: "second.pdf" });
		await downloads.arming;
		downloads.setRunActive(true);
		const abort = new AbortController();
		const canceled = rejectionOf(downloads.wait({ filename: "third.pdf", signal: abort.signal }));
		abort.abort();
		await canceled;
		emit(item({ filename: a, state: "complete" }));
		expect((await first).path).toBe(a);
		emit(item({ id: 8, filename: b, state: "complete" }));
		expect((await second).path).toBe(b);
		expect(sent.flatMap(c => (c.params.uniqueFilename ? [c.params.uniqueFilename] : []))).toEqual([
			"first.pdf",
			"second.pdf",
		]);
		expect(await Bun.file(a).text()).toBe("first");
		expect(await Bun.file(b).text()).toBe("second");
		await downloads.close();
	});

	it.each(["known", "pending"])(
		"keeps both files when Chrome's second filename is %s during a resume",
		async phase => {
			const { downloads, emit, item } = fakeRelayDownloads();
			await downloads.start();
			const dir = await tempDir();
			const old = path.join(dir, "old.pdf");
			const fresh = path.join(dir, "fresh.pdf");
			emit(item({ state: "interrupted", error: "NETWORK_FAILED" }));
			expect((await downloads.wait()).state).toBe("interrupted");
			const waiting = downloads.wait({ filename: "fresh.pdf" });
			await downloads.arming;
			emit(item({ id: 8, filename: phase === "known" ? fresh : "" }));
			await Bun.write(old, "older transfer");
			await Bun.write(fresh, "different transfer");
			emit(item({ state: "complete", resumeCount: 1, filename: old }));
			const first = await waiting;
			emit(item({ id: 8, state: "complete", filename: fresh }));
			const next = await downloads.wait();
			expect(await Bun.file(fresh).text()).toBe("different transfer");
			expect(await Bun.file(old).text()).toBe("older transfer");
			expect([first.path, next.path]).toEqual([old, fresh]);
			await downloads.close();
		},
	);

	it("keeps a completed file at its own path when two named downloads finish in reverse order", async () => {
		const { downloads, emit, item } = fakeRelayDownloads();
		await downloads.start();
		const dir = await tempDir();
		const a = path.join(dir, "first.pdf");
		const b = path.join(dir, "second.pdf");
		const first = downloads.wait({ filename: "first.pdf" });
		await downloads.arming;
		emit(item({ filename: a }));
		const second = downloads.wait({ filename: "second.pdf" });
		emit(item({ id: 8, filename: b }));
		await Bun.write(a, "first");
		await Bun.write(b, "second");
		emit(item({ id: 8, state: "complete", filename: b }));
		expect((await first).path).toBe(b);
		emit(item({ state: "complete", filename: a }));
		expect((await second).path).toBe(a);
		expect(await Bun.file(a).text()).toBe("first");
		expect(await Bun.file(b).text()).toBe("second");
		await downloads.close();
	});

	it("can reuse a relay path vacated by a previous move", async () => {
		const { downloads, emit, item } = fakeRelayDownloads();
		await downloads.start();
		const dir = await tempDir();
		const a = path.join(dir, "a.pdf");
		const b = path.join(dir, "b.pdf");
		const archive = path.join(dir, "archive.pdf");
		await Bun.write(a, "first");
		emit(item({ state: "complete", filename: a }));
		expect((await downloads.wait({ filename: "archive.pdf" })).path).toBe(archive);
		await Bun.write(b, "second");
		emit(item({ id: 8, state: "complete", filename: b }));
		expect((await downloads.wait({ filename: "a.pdf" })).path).toBe(a);
		expect(await Bun.file(archive).text()).toBe("first");
		expect(await Bun.file(a).text()).toBe("second");
		await downloads.close();
	});

	it("does not claim an unknown path reserved by a resumable Chrome download", async () => {
		const { downloads, emit, item } = fakeRelayDownloads();
		await downloads.start();
		emit(item({ state: "interrupted", error: "NETWORK_FAILED", canResume: true }));
		await downloads.wait();
		const saved = path.join(await tempDir(), "new.pdf");
		await Bun.write(saved, "new");
		emit(item({ id: 8, filename: saved, state: "complete" }));
		expect((await downloads.wait({ filename: "held.pdf" })).path).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("new");
		await downloads.close();
	});

	it("does not move a relay file whose source path is in use by another download", async () => {
		const { downloads, emit, item } = fakeRelayDownloads();
		await downloads.start();
		const saved = path.join(await tempDir(), "shared.pdf");
		await Bun.write(saved, "other");
		emit(item({ filename: saved, state: "complete" }));
		emit(item({ id: 8, filename: saved }));
		expect((await downloads.wait({ filename: "mine.pdf" })).path).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("other");
		await downloads.close();
	});

	it.skipIf(!SYMLINKS_USABLE)("leaves a symlink in place when a relay wait requests a different name", async () => {
		const { downloads, emit, item } = fakeRelayDownloads();
		await downloads.start();
		const dir = await tempDir();
		const file = path.join(dir, "original.pdf");
		const link = path.join(dir, "link.pdf");
		await Bun.write(file, "original");
		await fs.symlink(file, link);
		emit(item({ filename: link, state: "complete" }));
		expect((await downloads.wait({ filename: "mine.pdf" })).path).toBe(link);
		expect(await fs.readlink(link)).toBe(file);
		expect(await fs.readdir(dir)).toHaveLength(2);
		await downloads.close();
	});

	it.each(["EXDEV", "EPERM"])(
		"publishes across devices but keeps the original if linking is forbidden (%s)",
		async code => {
			const { downloads, emit, item } = fakeRelayDownloads();
			await downloads.start();
			const dir = await tempDir();
			const saved = path.join(dir, "download.pdf");
			await Bun.write(saved, "content");
			spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error(code), { code }));
			emit(item({ filename: saved, state: "complete" }));
			const result = await downloads.wait({ filename: "destination.pdf" });
			expect(result.path).toBe(code === "EXDEV" ? path.join(dir, "destination.pdf") : saved);
			expect(await Bun.file(result.path).text()).toBe("content");
			expect(await fs.readdir(dir)).toEqual([result.filename]);
			await downloads.close();
		},
	);

	it("warns when both names still refer to the same relay file after source removal fails", async () => {
		const { downloads, emit, item, notices } = fakeRelayDownloads();
		await downloads.start();
		const dir = await tempDir();
		const saved = path.join(dir, "download.pdf");
		const target = path.join(dir, "report.pdf");
		await Bun.write(saved, "content");
		spyOn(fs, "unlink").mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EACCES" }));
		emit(item({ filename: saved, state: "complete" }));
		expect((await downloads.wait({ filename: "report.pdf" })).path).toBe(saved);
		expect((await fs.stat(target)).ino).toBe((await fs.stat(saved)).ino);
		expect(notices.some(text => text.includes("same file") && text.includes(target) && text.includes(saved))).toBe(
			true,
		);
		await downloads.close();
	});

	it.each(["local", "EXDEV"])(
		"keeps Chrome's file when another file owns the requested path in a different folder (%s)",
		async mode => {
			const { downloads, emit, item, notices } = fakeRelayDownloads();
			await downloads.start();
			const dir = await tempDir();
			const saved = path.join(await tempDir(), "statement.pdf");
			const target = path.join(dir, "statement.pdf");
			await Bun.write(saved, "new");
			await Bun.write(target, "original");
			if (mode === "EXDEV") {
				spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error(mode), { code: mode }));
			}
			emit(item({ filename: saved, state: "complete" }));
			const result = await downloads.wait({ dir, filename: "statement.pdf" });
			expect(await Bun.file(target).text()).toBe("original");
			expect(await Bun.file(saved).text()).toBe("new");
			expect(result.path).toBe(saved);
			expect(downloads.list()).toEqual([result]);
			expect(notices.some(text => text.includes(target) && text.includes(saved))).toBe(true);
			expect(await fs.readdir(dir)).toEqual(["statement.pdf"]);
			await downloads.close();
		},
	);

	it.each(["abort", "close", "reserve", "unknown", "failure"])(
		"retains the Chrome path if placement becomes unsafe during a reservation check (%s)",
		async mode => {
			const gate = Promise.withResolvers<unknown>();
			const asked = Promise.withResolvers<void>();
			const { downloads, emit, item } = fakeRelayDownloads(method => {
				if (method !== "OMP.downloadReserved") return {};
				asked.resolve();
				return gate.promise;
			});
			await downloads.start();
			const dir = await tempDir();
			const saved = path.join(dir, "statement.pdf");
			const target = path.join(dir, "result.pdf");
			await Bun.write(saved, "saved");
			const abort = new AbortController();
			const waiting = downloads.wait({ filename: "result.pdf", signal: abort.signal });
			await downloads.arming;
			emit(item({ filename: saved, state: "complete" }));
			await asked.promise;
			if (mode === "abort" || mode === "close") {
				const rejected = rejectionOf(waiting);
				if (mode === "abort") abort.abort(new Error("stop placement"));
				else await downloads.close();
				gate.resolve({ reserved: false });
				expect(await rejected).toBeInstanceOf(Error);
			} else {
				if (mode === "reserve") emit(item({ id: 8, filename: target }));
				if (mode === "failure") gate.reject(new Error("disconnected"));
				else gate.resolve(mode === "unknown" ? {} : { reserved: false });
				expect((await waiting).path).toBe(saved);
			}
			expect(await Bun.file(saved).text()).toBe("saved");
			expect(await Bun.file(target).exists()).toBeFalse();
			await downloads.close();
		},
	);

	it("returns the published relay fetch even if temporary-file cleanup fails", async () => {
		const directory = await tempDir();
		const replies = [
			{ ok: true, id: "reader", url: "https://example.test/receipt.pdf", contentType: "application/pdf" },
			{ data: btoa("saved"), done: true },
		];
		const page = { evaluate: async () => replies.shift() } as unknown as Page;
		const remove = spyOn(fs, "rm").mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EACCES" }));
		const result = await fetchFileFromPage(page, "https://example.test/receipt.pdf", {
			directory,
			reserved: async () => false,
		});
		expect(remove).toHaveBeenCalledTimes(1);
		expect(result.path).toBe(path.join(directory, "receipt.pdf"));
		expect(await Bun.file(result.path).text()).toBe("saved");
	});

	it("preserves both downloads when two relay tabs place the same name concurrently", async () => {
		const dir = await tempDir();
		const results = await Promise.all(
			["a", "b"].map(async name => {
				const { downloads, emit, item } = fakeRelayDownloads();
				await downloads.start();
				const saved = path.join(dir, `${name}.pdf`);
				await Bun.write(saved, name);
				const wait = downloads.wait({ filename: "report.pdf" });
				await downloads.arming;
				emit(item({ filename: saved, state: "complete" }));
				const result = await wait;
				await downloads.close();
				return result;
			}),
		);
		expect(results.map(result => result.path)).toContain(path.join(dir, "report.pdf"));
		expect(await Promise.all(results.map(result => Bun.file(result.path).text()))).toEqual(["a", "b"]);
	});

	it("reports a download Chrome refused as blocked", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		emit(item({ state: "interrupted", error: "FILE_BLOCKED" }));
		expect(await downloads.wait()).toMatchObject({ state: "blocked", error: "FILE_BLOCKED" });
	});

	it("fails a relay wait at once when Chrome's multiple-downloads setting blocks the site", async () => {
		const { downloads, sent } = fakeRelayDownloads(method =>
			method === "OMP.armDownloads"
				? { setting: { origin: "https://bank.example", setting: "block", changed: false } }
				: {},
		);
		await downloads.start();
		const error = await rejectionOf(downloads.wait());
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(
			"blocked by the multiple-downloads setting for https://bank.example",
		);
		expect(sent.map(command => [command.method, command.params.wait])).toEqual([
			["OMP.armDownloads", undefined],
			["OMP.armDownloads", true],
		]);
		const named = await rejectionOf(downloads.wait({ filename: "blocked.pdf" }));
		expect(named).toBeInstanceOf(ToolError);
		expect(sent.some(c => c.params.wait && c.params.uniqueFilename === "blocked.pdf")).toBe(true);
		expect(sent.some(c => c.params.wait && "filename" in c.params)).toBeFalse();
		expect(sent.at(-1)).toMatchObject({ method: "OMP.armDownloads", params: { armed: false } });
		expect(sent.at(-1)?.params).not.toHaveProperty("filename");
		expect(sent.at(-1)?.params).not.toHaveProperty("wait");
	});

	it("tells the user once when a wait lets the site download without Chrome's prompt", async () => {
		const { downloads, notices } = fakeRelayDownloads(() => ({
			setting: { origin: "https://bank.example", setting: "allow", changed: true },
		}));
		await downloads.start();
		const controller = new AbortController();
		const first = rejectionOf(downloads.wait({ signal: controller.signal }));
		await downloads.arming;
		controller.abort(new Error("done"));
		await first;
		const again = new AbortController();
		const second = rejectionOf(downloads.wait({ signal: again.signal }));
		await downloads.arming;
		again.abort(new Error("done"));
		await second;
		expect(notices.filter(text => text.includes("https://bank.example"))).toHaveLength(1);
	});

	it("takes no other tab's relay downloads, and names what it saw when its wait times out", async () => {
		const { downloads, listeners, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const since = Date.now();
		emit(item({ state: "complete", filename: "/elsewhere/other.csv" }), "PAGEx.2");
		listeners.get("OMP.downloadSeen")!({
			targetId: "PAGEx.1",
			url: "https://other.example/report.pdf",
			reason: "it started in another tab omp drives",
		});
		expect(downloads.list()).toEqual([]);
		expect(downloads.timeoutNote(since)).toBe(
			"a download of https://other.example/report.pdf started but is not this tab's: it started in another tab omp drives",
		);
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

	it("names and moves a download where the wait asks, and saves a PDF the tab opens as its download", async () => {
		const pdf =
			"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
		const server = serve(url => {
			if (url.pathname === "/file") return attachment();
			if (url.pathname === "/statement.pdf")
				return new Response(pdf, { headers: { "content-type": "application/pdf" } });
			return html(`${LINK}<a id="pdf" href="/statement.pdf">statement</a>`);
		});
		const { run, open } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href });
		const wanted = await tempDir();
		const placed = (await run(
			name,
			`const pending = tab.waitForDownload({ dir: ${JSON.stringify(wanted)}, filename: "renamed.bin", timeout: 5000 }); await tab.click('#download'); return await pending;`,
		)) as { path: string; filename: string; state: string };
		expect(placed).toMatchObject({
			path: path.join(wanted, "renamed.bin"),
			filename: "renamed.bin",
			state: "complete",
		});
		expect(new Uint8Array(await Bun.file(placed.path).arrayBuffer())).toEqual(payload);

		const saved = (await run(
			name,
			"const pending = tab.waitForDownload({ timeout: 8000 }); await tab.click('#pdf'); return await pending;",
		)) as { path: string; mimeType: string; state: string };
		tempDirs.push(path.dirname(saved.path));
		expect(saved).toMatchObject({ state: "complete" });
		expect(await Bun.file(saved.path).text()).toBe(pdf);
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
