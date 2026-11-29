import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { mockCmux, releaseBrowserTestTabs } from "../helpers/Ucodingagen3";

const name = "cmux-test-tab";
async function open(screenshotDir?: string) {
	const cwd = os.tmpdir();
	const browser = await acquireBrowser({ kind: "cmux", socketPath: `/tmp/${name}.sock`, surface: name }, { cwd });
	const { tab } = await acquireTab(name, browser, { timeoutMs: 5_000, ownerSessionId: "session-cmux-test" });
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "browser.screenshotDir": screenshotDir }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	return { tab, run: (code: string, timeoutMs = 5_000) => runInTab(name, { code, timeoutMs, session }) };
}

afterEach(async () => {
	try {
		await releaseBrowserTestTabs();
	} finally {
		vi.restoreAllMocks();
	}
});

describe("cmux run lifetime (#4499)", () => {
	it.each([
		["pending socket call", 'await tab.goto("https://example.test");'],
		["run-scoped wait", "await wait(60_000);"],
	])("tab close cancels a %s without an unhandled rejection", async (kind, code) => {
		const navStarted = Promise.withResolvers<void>();
		const navGate = Promise.withResolvers<{ url: string }>();
		mockCmux({
			request: async method => {
				if (method !== "browser.navigate") return;
				navStarted.resolve();
				return await navGate.promise;
			},
		});
		const { tab, run } = await open();
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const pending = run(code, 60_000);
			if (kind === "pending socket call") await navStarted.promise;
			for (let i = 0; i < 32 && tab.pending.size === 0; i++) await Promise.resolve();
			const signal = tab.pending.values().next().value?.closeAc?.signal;
			expect(signal?.aborted).toBe(false);
			expect(await releaseTab(name, { kill: false })).toBe(true);
			await expect(pending).rejects.toThrow(`Tab "${name}" was closed`);
			expect(signal?.aborted).toBe(true);
			expect(signal?.reason).toMatchObject({ message: `Tab "${name}" was closed` });
			for (let i = 0; i < 8; i++) await Promise.resolve();
			expect(unhandled).toEqual([]);
			expect(getTabsMapForTest().has(name)).toBe(false);
		} finally {
			navGate.resolve({ url: "https://example.test" });
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("logs a user continuation rejection after its cmux run ends", async () => {
		mockCmux();
		const release = Promise.withResolvers<void>();
		const warning = Promise.withResolvers<void>();
		const globals = globalThis as typeof globalThis & { __ompLateRejectionGate?: Promise<void> };
		globals.__ompLateRejectionGate = release.promise;
		const warn = spyOn(logger, "warn").mockImplementation(message => {
			if (message === "Unhandled rejection after browser run ended") warning.resolve();
		});
		try {
			const { run } = await open();
			const result = await run(`
				const entered = Promise.withResolvers();
				void tab.title().then(async () => {
					entered.resolve();
					await globalThis.__ompLateRejectionGate;
					throw new Error("late cmux continuation failed");
				});
				await entered.promise;
				return "completed";
			`);
			expect(result.returnValue).toBe("completed");
			release.resolve();
			await warning.promise;
			expect(warn).toHaveBeenCalledWith("Unhandled rejection after browser run ended", {
				runId: expect.any(String),
				error: "late cmux continuation failed",
			});
		} finally {
			release.resolve();
			delete globals.__ompLateRejectionGate;
		}
	});

	it("fails the run if a browser rejection is rethrown through a native combinator", async () => {
		mockCmux({
			request(method) {
				if (method === "browser.navigate") throw new Error("navigation failed");
			},
		});
		const { run } = await open();
		await expect(
			run(`
			void Promise.all([tab.goto("https://example.test")]).catch(reason => { throw reason; });
			await wait(60_000);
		`),
		).rejects.toThrow("Unhandled rejection (missing await?): navigation failed");
	});

	it("aborts the facade before a floated continuation can navigate", async () => {
		const started = Promise.withResolvers<void>();
		const title = Promise.withResolvers<{ value: string }>();
		let titleRequests = 0;
		const { request } = mockCmux({
			request: async (method, params) => {
				if (method === "browser.eval" && params.script === "document.title" && ++titleRequests > 1) {
					started.resolve();
					return await title.promise;
				}
			},
		});
		const { run } = await open();
		try {
			const result = await run('void tab.title().then(() => tab.goto("https://late.example")); return "completed";');
			expect(result.returnValue).toBe("completed");
			await started.promise;
			title.resolve({ value: "ready" });
			for (let i = 0; i < 8; i++) await Promise.resolve();
			expect(request.mock.calls.some(([method]) => method === "browser.navigate")).toBe(false);
		} finally {
			title.resolve({ value: "ready" });
		}
	});
});

describe("cmux screenshot results", () => {
	it.each([false, true])("saves locally and ignores the daemon path (configured dir: %s)", async configured => {
		using temp = TempDir.createSync("@omp-cmux-shot-");
		const png = encodeRawPng(new Uint8Array(3), 1, 1, 3).toBase64();
		const daemonPath = "/workspace/screenshots/daemon-owned.png";
		mockCmux({
			request: method => (method === "browser.screenshot" ? { path: daemonPath, png_base64: png } : undefined),
		});
		const { run } = await open(configured ? temp.path() : undefined);
		const { returnValue } = await run("return await tab.screenshot({ silent: true });");
		if (typeof returnValue !== "string") throw new Error("tab.screenshot() did not return a path");
		try {
			expect(path.dirname(returnValue)).toBe(configured ? temp.path() : os.tmpdir());
			expect(returnValue).not.toBe(daemonPath);
			expect(await Bun.file(returnValue).exists()).toBe(true);
		} finally {
			await fs.rm(returnValue, { force: true });
		}
	});

	it.each([
		["measured", { value: 1000 }, "1000x10 viewport", '"x":500,"y":5'],
		["missing", { value: "" }, "scale to CSS pixels could not be read", '"x":1000,"y":100'],
		["failed", new Error("eval failed"), "scale to CSS pixels could not be read", '"x":1000,"y":100'],
	] as const)("uses %s viewport width for screenshot click coordinates", async (_kind, width, note, coordinates) => {
		// Vision pads this 2x capture to 2000x200; its center maps to the 1000x10 viewport center.
		const png = encodeRawPng(new Uint8Array(2000 * 20 * 3), 2000, 20, 3).toBase64();
		const { request } = mockCmux({
			request(method, params) {
				if (method === "browser.screenshot") return { png_base64: png };
				if (method !== "browser.eval" || params.script !== "window.innerWidth") return;
				if (width instanceof Error) throw width;
				return width;
			},
		});
		const { run } = await open();
		const result = await run("const shot = await tab.screenshot(); await tab.clickAt(1000, 100); return shot;");
		try {
			const text = result.displays.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			expect(text).toContain(note);
			expect(result.displays.filter(block => block.type === "image")).toHaveLength(1);
			const click = request.mock.calls.find(([, params]) => String(params.script).includes("clickCount"));
			expect(click?.[1].script).toContain(coordinates);
		} finally {
			if (typeof result.returnValue === "string") await fs.rm(result.returnValue);
		}
	});
});
