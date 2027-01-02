import { scheduler } from "node:timers/promises";
import { afterAll, describe, expect, test, vi } from "bun:test";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { isPuppeteerTimeout, loadPuppeteer } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { navigateMainFrame } from "@oh-my-pi/pi-coding-agent/tools/browser/navigation";
import { getTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { type Page, TimeoutError } from "puppeteer-core";
import { chromiumAvailable } from "./chromium-probe";
import { browserInvoker, cleanUpBrowser, managedChromiumSession } from "../helpers/ucodingagen7";

// Release builds minify class names, and Puppeteer names each error after its class, so its
// timeouts are named like `Og` in the shipped binary. These tests rename the class the same way.

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const server = Bun.serve({
	port: 0,
	// `/never-commits` must outlive the run budget instead of Bun's 10s idle cut.
	idleTimeout: 0,
	fetch(request) {
		// Never answers, so a navigation to it never commits.
		if (new URL(request.url).pathname === "/never-commits") return Promise.withResolvers<Response>().promise;
		return new Response("<!doctype html><title>start</title>", { headers: { "content-type": "text/html" } });
	},
});
const baseUrl = `http://127.0.0.1:${server.port}`;

afterAll(async () => {
	await cleanUpBrowser();
	server.stop(true);
}, 30_000);

function createHost() {
	return browserInvoker(managedChromiumSession(), "browser-release-build-timeouts");
}

test("raises a main-frame wait past its timeout as Puppeteer's timeout, still named TimeoutError", async () => {
	// The tab worker loads Puppeteer before any navigation; the timeout is built from that load.
	await loadPuppeteer();
	const events = new Set<string>();
	const page = {
		mainFrame: () => ({ _lifecycleEvents: events }),
		isClosed: () => false,
		browser: () => ({ connected: true }),
	} as unknown as Page;
	const nameDescriptor = Object.getOwnPropertyDescriptor(TimeoutError, "name")!;
	Object.defineProperty(TimeoutError, "name", { ...nameDescriptor, value: "Og" });
	vi.useFakeTimers();
	try {
		const navigation = navigateMainFrame(page, "load", 60, undefined, async () => null).catch(err => err);
		// The wait polls every 50 ms and must read last at its deadline, before the load that lands at 90 ms.
		setTimeout(() => events.add("load"), 90);
		for (const ms of [50, 10, 40]) {
			// The frame is a stub, so one loop turn takes the wait to its next timer.
			await scheduler.yield();
			vi.advanceTimersByTime(ms);
		}
		const error = await navigation;
		// tab.goto stops the pending load only for an error it recognizes as Puppeteer's timeout.
		expect(isPuppeteerTimeout(error)).toBe(true);
		// back/forward/reload pass this error to the agent's cell, which may match on the name.
		expect(error.name).toBe("TimeoutError");
		expect(error.message).toBe("Navigation timeout of 60 ms exceeded");
	} finally {
		vi.useRealTimers();
		Object.defineProperty(TimeoutError, "name", nameDescriptor);
	}
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser timeouts with release-build class names", () => {
	test("tab.goto stops a navigation that never commits", async () => {
		// The tab worker must share this process's renamed class: worker threads failing to start
		// puts a tab on the inline worker. bun runs a file's tests one at a time, so no other browser
		// call is in flight while `Worker` or the class name is replaced.
		const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
		Object.defineProperty(globalThis, "Worker", {
			...workerDescriptor,
			value: function UnavailableWorker(): never {
				throw new Error("Worker threads unavailable");
			},
		});
		const invoke = createHost();
		try {
			await invoke({ action: "open", name: "minified-timeout", url: `${baseUrl}/start` });
		} finally {
			Object.defineProperty(globalThis, "Worker", workerDescriptor);
		}
		expect(getTab("minified-timeout")).toMatchObject({ worker: { mode: "inline" } });
		const nameDescriptor = Object.getOwnPropertyDescriptor(TimeoutError, "name")!;
		Object.defineProperty(TimeoutError, "name", { ...nameDescriptor, value: "Og" });
		try {
			const error = await invoke({
				action: "run",
				name: "minified-timeout",
				timeout: 3,
				code: `await tab.goto(${JSON.stringify(`${baseUrl}/never-commits`)});`,
			}).catch(err => err);
			expect((error as Error).message).toMatch(/^tab\.goto\(.*\) timed out after \d+ms; pending navigation stopped/);
		} finally {
			Object.defineProperty(TimeoutError, "name", nameDescriptor);
		}
		// The stopped navigation no longer holds the page, so the next call answers on the old document.
		const { details } = await invoke({
			action: "run",
			name: "minified-timeout",
			timeout: 3,
			code: "return tab.url();",
		});
		expect(details).toMatchObject({ value: `${baseUrl}/start` });
	}, 60_000);

	test("Puppeteer's own selector timeout is TimeoutError in tab.run and in Eval without renaming the class", async () => {
		const invoke = createHost();
		const name = "minified-selector-timeout";
		// Force an inline worker so this process and the tab worker share one TimeoutError class.
		const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
		Object.defineProperty(globalThis, "Worker", {
			...workerDescriptor,
			value: function UnavailableWorker(): never {
				throw new Error("Worker threads unavailable");
			},
		});
		try {
			await invoke({ action: "open", name, url: `${baseUrl}/start` });
		} finally {
			Object.defineProperty(globalThis, "Worker", workerDescriptor);
		}
		expect(getTab(name)).toMatchObject({ worker: { mode: "inline" } });

		const innerWaitCode = [
			"try {",
			'\tawait page.waitForSelector(".missing", { timeout: 50 });',
			'\treturn { name: "NO_TIMEOUT", headerOk: false };',
			"} catch (error) {",
			'\treturn { name: error.name, headerOk: String(error.stack).split("\\n")[0] === "TimeoutError: " + error.message };',
			"}",
		].join("\n");
		const outerWaitCode = 'await page.waitForSelector(".missing", { timeout: 50 });';

		const nameDescriptor = Object.getOwnPropertyDescriptor(TimeoutError, "name")!;
		Object.defineProperty(TimeoutError, "name", { ...nameDescriptor, value: "Og" });
		try {
			const session = managedChromiumSession();
			const prelude = createBrowserPrelude(session);
			session.getEvalPreludes = () => [prelude];
			const result = await executeJs(
				[
					`const tab = browser.tab(${JSON.stringify(name)});`,
					`const inner = await tab.run(${JSON.stringify(innerWaitCode)}, { timeout: 5 });`,
					'let outer = { name: "NO_TIMEOUT", headerOk: false };',
					"try {",
					`\tawait tab.run(${JSON.stringify(outerWaitCode)}, { timeout: 5 });`,
					"} catch (error) {",
					'\touter = { name: error.name, headerOk: String(error.stack).split("\\n")[0] === "TimeoutError: " + error.message };',
					"}",
					'print("INNER_NAME " + inner.name);',
					'print("INNER_HEADER_OK " + inner.headerOk);',
					'print("OUTER_NAME " + outer.name);',
					'print("OUTER_HEADER_OK " + outer.headerOk);',
				].join("\n"),
				{ cwd: session.cwd, sessionId: `browser-timeout-${crypto.randomUUID()}`, session, timeoutMs: 30_000 },
			);
			expect(result.exitCode).toBe(0);
			expect(reportedField(result.output, "INNER_NAME")).toBe("TimeoutError");
			expect(reportedField(result.output, "INNER_HEADER_OK")).toBe("true");
			expect(reportedField(result.output, "OUTER_NAME")).toBe("TimeoutError");
			expect(reportedField(result.output, "OUTER_HEADER_OK")).toBe("true");
			// The shared class keeps its own name: each timeout gets its name at construction.
			expect(TimeoutError.name).toBe("Og");
		} finally {
			Object.defineProperty(TimeoutError, "name", nameDescriptor);
		}
	}, 60_000);

	test("a Puppeteer timeout tagged with a regex-like name still reaches Eval as TimeoutError", async () => {
		const invoke = createHost();
		const name = "tagged-selector-timeout";
		// A real worker thread isolates a worker failure from the test runner.
		await invoke({ action: "open", name, url: `${baseUrl}/start` });
		expect(getTab(name)).toMatchObject({ worker: { mode: "worker" } });

		const taggedRethrowCode = [
			"try {",
			'\tawait page.waitForSelector(".missing", { timeout: 50 });',
			"} catch (error) {",
			'\terror.name = "TimeoutError [checkout";',
			"\tthrow error;",
			"}",
		].join("\n");
		const session = managedChromiumSession();
		const prelude = createBrowserPrelude(session);
		session.getEvalPreludes = () => [prelude];
		const result = await executeJs(
			[
				`const tab = browser.tab(${JSON.stringify(name)});`,
				'let outer = { name: "NO_TIMEOUT", messageOk: false, headerOk: false };',
				"try {",
				`\tawait tab.run(${JSON.stringify(taggedRethrowCode)}, { timeout: 5 });`,
				"} catch (error) {",
				'\touter = { name: error.name, messageOk: error.message.includes("Waiting for selector"), headerOk: String(error.stack).split("\\n")[0] === "TimeoutError: " + error.message };',
				"}",
				'print("OUTER_NAME " + outer.name);',
				'print("OUTER_MESSAGE_OK " + outer.messageOk);',
				'print("OUTER_HEADER_OK " + outer.headerOk);',
			].join("\n"),
			{ cwd: session.cwd, sessionId: `browser-timeout-${crypto.randomUUID()}`, session, timeoutMs: 30_000 },
		);
		expect(result.exitCode).toBe(0);
		expect(reportedField(result.output, "OUTER_NAME")).toBe("TimeoutError");
		expect(reportedField(result.output, "OUTER_MESSAGE_OK")).toBe("true");
		expect(reportedField(result.output, "OUTER_HEADER_OK")).toBe("true");
	}, 60_000);
});

function reportedField(output: string, key: string): string {
	const line = output.split("\n").find(entry => entry.startsWith(`${key} `));
	if (line === undefined) throw new Error(`Eval cell did not report ${key}:\n${output}`);
	return line.slice(key.length + 1).trim();
}
