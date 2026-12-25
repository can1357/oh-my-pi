import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	cmuxSnapshotToObservation,
	mapWaitUntil,
	resolveCmuxKind,
	serializeEval,
} from "@oh-my-pi/pi-coding-agent/tools/browser";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import { serializeEvalWithEnvelope, unwrapEvalEnvelope } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/rpc";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";

const SOCKET = "/tmp/cmux.sock";
const PNG = encodeRawPng(new Uint8Array(3), 1, 1, 3).toBase64();

/** A cmux tab whose socket requests are recorded as `[method, params, options]`. */
function cmuxTab(): { tab: CmuxTab; calls: unknown[][] } {
	const calls: unknown[][] = [];
	const request = async (...args: unknown[]) => {
		calls.push(args);
		if (args[0] === "browser.screenshot") return { png_base64: PNG };
		return {};
	};
	return { tab: new CmuxTab({ client: { request } as never, surfaceId: "s" }), calls };
}

it("resolveCmuxKind reads the socket env and the surface, with PI_BROWSER_CMUX overriding the setting", () => {
	const env = { CMUX_SOCKET_PATH: SOCKET };
	const cmux = { kind: "cmux" as const, socketPath: SOCKET, password: undefined, surface: undefined };
	expect(resolveCmuxKind(null, { ...env, CMUX_SOCKET_PASSWORD: "pw" })).toEqual({ ...cmux, password: "pw" });
	expect(resolveCmuxKind({ surface: "uuid" }, env)).toEqual({ ...cmux, surface: "uuid" });
	expect(resolveCmuxKind({ settingEnabled: false }, { ...env, PI_BROWSER_CMUX: "1" })).toEqual(cmux);
	expect(resolveCmuxKind(null, {})).toBeNull();
	expect(resolveCmuxKind(null, { ...env, PI_BROWSER_CMUX: "0" })).toBeNull();
	expect(resolveCmuxKind({ settingEnabled: false }, env)).toBeNull();
});

describe("cmux observation and RPC helpers", () => {
	const viewport = { width: 800, height: 600, deviceScaleFactor: 2 };
	const metrics = {
		innerWidth: 800,
		innerHeight: 600,
		dpr: 2,
		scrollX: 10,
		scrollY: 20,
		scrollWidth: 1200,
		scrollHeight: 1800,
	};

	it("maps refs in numeric order with viewport and scroll, preferring top-level url and title", () => {
		const refs = { e2: { role: "link", name: "Home" }, e1: { role: "button" }, bad: { role: "ignored", name: "x" } };
		expect(cmuxSnapshotToObservation({ refs, page: { url: "https://x/", title: "X" } }, viewport, metrics)).toEqual(
			expect.objectContaining({
				url: "https://x/",
				title: "X",
				viewport,
				scroll: { x: 10, y: 20, width: 800, height: 600, scrollWidth: 1200, scrollHeight: 1800 },
				elements: [
					{ id: 1, role: "button", name: undefined, states: [] },
					{ id: 2, role: "link", name: "Home", states: [] },
				],
			}),
		);
		const page = { url: "https://page/", title: "Page" };
		expect(cmuxSnapshotToObservation({ url: "https://top/", title: "Top", page }, viewport, metrics)).toMatchObject({
			url: "https://top/",
			title: "Top",
		});
	});

	it("serializes eval strings and functions, and maps waitUntil to cmux load states", () => {
		const makePair: (a: unknown, b: unknown) => unknown[] = (a, b) => [a, b];
		expect(serializeEval("document.title", [])).toBe("document.title");
		expect(serializeEval(makePair, [1, 2])).toBe("((a, b) => [a, b])(1,2)");
		const waits = ["domcontentloaded", "load", "networkidle0", "networkidle2", undefined] as const;
		expect(waits.map(waitUntil => mapWaitUntil(waitUntil))).toEqual([
			"interactive",
			"complete",
			"complete",
			"complete",
			"complete",
		]);
	});

	/** Evaluates the envelope as the daemon does and round-trips it through JSON like the socket. */
	const unwrap = (source: string | ((...args: unknown[]) => unknown), args: unknown[] = []) =>
		unwrapEvalEnvelope(
			JSON.parse(JSON.stringify(new Function(`return (${serializeEvalWithEnvelope(source, args)})`)())),
			"tab.evaluate()",
		);

	it("returns values through the eval envelope and names thrown errors and Promise returns", () => {
		expect(unwrap("1 + 1")).toBe(2);
		expect(unwrap(((a: number, b: number) => a * b) as (...args: unknown[]) => unknown, [6, 7])).toBe(42);
		expect(unwrap("undefined")).toBeNull();
		// Regression: a throwing script came back as the daemon's opaque `js_error`.
		expect(() => unwrap("(() => { throw new Error('boom from page') })()")).toThrow(/boom from page/);
		expect(() => unwrap("Promise.resolve(1)")).toThrow(/synchronously/);
	});
});

describe("cmux page screenshots", () => {
	function screenshotTab(cwd: string) {
		const fixture = cmuxTab();
		fixture.tab.setRunContext({
			timeoutMs: 5_000,
			deadline: Date.now() + 5_000,
			signal: new AbortController().signal,
			session: { cwd },
			output: new RunOutput(),
			screenshots: [],
		});
		return fixture;
	}

	it.each(["binary", "base64"] as const)(
		"writes a page.screenshot() capture and returns the same bytes as %s",
		async encoding => {
			using temp = TempDir.createSync("omp-cmux-page-shot-");
			const { tab } = screenshotTab(temp.path());
			const dest = temp.join("view.png");
			const result = await tab.page.screenshot({
				encoding,
				fullPage: false,
				path: encoding === "binary" ? "view.png" : dest,
				type: "png",
			});
			const saved = Buffer.from(await Bun.file(dest).arrayBuffer());
			expect(saved.toString("base64")).toBe(PNG);
			expect(result).toEqual(encoding === "binary" ? saved : saved.toString("base64"));
		},
	);

	it.each([
		["without a path", undefined],
		["with a path", "view.png"],
	] as const)("scrolls to the selector before capturing the viewport %s", async (_, filename) => {
		using temp = TempDir.createSync("omp-cmux-page-shot-");
		const { tab, calls } = screenshotTab(temp.path());
		const result = await tab.page.screenshot({ selector: "#below-fold", path: filename, encoding: "base64" });
		expect(calls.map(([method, params]) => [method, params])).toEqual([
			["browser.scroll_into_view", { surface_id: "s", selector: "#below-fold" }],
			["browser.screenshot", { surface_id: "s" }],
		]);
		expect(result).toBe(PNG);
		if (filename !== undefined) {
			const dest = temp.join(filename);
			expect(Buffer.from(await Bun.file(dest).arrayBuffer()).toString("base64")).toBe(PNG);
		}
	});

	it("rejects JPEG inferred from a decoded file URL but honors an explicit PNG type", async () => {
		using temp = TempDir.createSync("omp-cmux-page-shot-");
		const { tab } = screenshotTab(temp.path());
		const dest = temp.join("view.jpg");
		const fileUrl = pathToFileURL(dest).href.replace(/\.jpg$/, "%2Ejpg");
		await expect(tab.page.screenshot({ path: fileUrl })).rejects.toThrow(/type "jpeg"/);
		await expect(Bun.file(dest).exists()).resolves.toBe(false);
		await tab.page.screenshot({ path: fileUrl, type: "png" });
		expect(Buffer.from(await Bun.file(dest).arrayBuffer()).toString("base64")).toBe(PNG);
	});

	it("rejects page.screenshot() to a missing directory without creating it", async () => {
		using temp = TempDir.createSync("omp-cmux-page-shot-");
		const { tab } = screenshotTab(temp.path());
		await expect(tab.page.screenshot({ path: "missing/view.png" })).rejects.toThrow(/ENOENT/);
		await expect(fs.stat(temp.join("missing"))).rejects.toThrow(/ENOENT/);
	});

	it.each([
		["fullPage", { fullPage: true }],
		["type", { type: "jpeg" }],
		["type inferred from path", { path: "view.jpg" }],
		["quality", { quality: 80 }],
	] as const)("refuses unsupported page.screenshot() option %s", async (option, opts) => {
		using temp = TempDir.createSync("omp-cmux-page-shot-");
		const { tab } = screenshotTab(temp.path());
		const result = tab.page.screenshot({ encoding: "binary", ...opts });
		await expect(result).rejects.toBeInstanceOf(ToolError);
		await expect(result).rejects.toThrow(new RegExp(`\\b${option.split(" ", 1)[0]}\\b`));
	});
});

describe("CmuxTab", () => {
	it("refuses a button or click count it cannot press instead of clicking once", async () => {
		const { tab, calls } = cmuxTab();
		const handle = await tab.waitFor("#menu");
		await handle.click();
		await expect(handle.click({ button: "right" })).rejects.toBeInstanceOf(ToolError);
		await expect(handle.click({ count: 2 })).rejects.toBeInstanceOf(ToolError);
		await expect(tab.click("#menu", { button: "right" })).rejects.toBeInstanceOf(ToolError);
		await expect(tab.click("#menu", { count: 2 })).rejects.toBeInstanceOf(ToolError);
		expect(calls.map(([method]) => method)).toEqual(["browser.wait", "browser.click"]);
	});

	it("reads press(selector, key) and focuses before the key", async () => {
		const { tab, calls } = cmuxTab();
		await tab.press("body", "Escape");
		expect(calls).toEqual([
			["browser.focus", { surface_id: "s", selector: "body" }, { timeoutMs: undefined }],
			["browser.press", { surface_id: "s", key: "Escape" }, { timeoutMs: undefined }],
		]);
	});

	it("ends a RegExp waitForText at its timeout while the page never answers", async () => {
		const request = () => new Promise<never>(() => {});
		const tab = new CmuxTab({ client: { request } as never, surfaceId: "s" });
		expect(await rejectionOf(tab.waitForText(/x/, { timeout: 50 }))).toMatchObject({
			message: "tab.waitForText(/x/) timed out after 50ms",
		});
	});

	// A subprocess: bun test itself fails on any unhandled rejection, which would hide whether the host survived.
	it("fails the run on a floating guest rejection without exiting the host, hinting at page globals", async () => {
		const runs = [
			`const { promise, reject } = Promise.withResolvers();
			reject(new Error("boom"));
			await Bun.file("package.json").text();
			await promise.catch(() => undefined);`,
			`Promise.resolve().then(() => document.title);
			await Bun.file("package.json").text();`,
		];
		const probe = `
import { spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

const cwd = process.cwd();
spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => undefined);
spyOn(CmuxSocketClient.prototype, "request").mockImplementation(async method => {
	if (method === "browser.open_split") return { surface_id: "probe", url: "about:blank" };
	if (method === "browser.url.get") return { url: "about:blank" };
	if (method === "browser.snapshot") return { page: { html: "" } };
	if (method === "browser.eval") return { value: "" };
	return {};
});
const browser = await acquireBrowser({ kind: "cmux", socketPath: "/tmp/unused-cmux.sock", surface: "probe" }, { cwd });
await acquireTab("probe", browser, { timeoutMs: 5_000 });
const session = { cwd, hasUI: false, settings: Settings.isolated({}), getSessionFile: () => null };
for (const code of ${JSON.stringify(runs)}) {
	await runInTab("probe", { code, timeoutMs: 10_000, session }).then(
		() => process.stdout.write("unexpected success\\n"),
		error => process.stdout.write(\`caught:\${error.message}\\n\`),
	);
}
await releaseTab("probe", { kill: false });
`;
		const proc = Bun.spawn([process.execPath, "--eval", probe], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		expect(stderr).not.toContain("[Unhandled Rejection]");
		expect(stdout).toStartWith("caught:Unhandled rejection (missing await?): boom\ncaught:");
		expect(stdout).toContain("caught:Unhandled rejection (missing await?): document is not defined");
		expect(stdout).toContain("tab.run code runs in omp's Bun runtime, not in the page");
		expect(stdout).toContain("run page code with tab.evaluate(...)");
	});
});
