import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { closeLaunchedBrowser, launchHeadlessBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import type { Browser, Page } from "puppeteer-core";
import { IsolatedWorld } from "puppeteer-core/lib/puppeteer/cdp/IsolatedWorld.js";
import { MAIN_WORLD } from "puppeteer-core/lib/puppeteer/cdp/IsolatedWorlds.js";
import { EventEmitter } from "puppeteer-core/lib/puppeteer/common/EventEmitter.js";
import { TimeoutSettings } from "puppeteer-core/lib/puppeteer/common/TimeoutSettings.js";
import {
	getSourcePuppeteerURLIfAvailable,
	withSourcePuppeteerURLIfNone,
} from "puppeteer-core/lib/puppeteer/common/util.js";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

declare const location: { hostname: string };
declare const document: { body: { dataset: { ready?: string }; isConnected: boolean } | null };

const CHROMIUM_AVAILABLE = await chromiumAvailable();

function mainWorldReady(): boolean {
	//!world=main
	return true;
}

describe.skipIf(!CHROMIUM_AVAILABLE)("main-world Puppeteer waits", () => {
	let browser: Browser;
	let userDataDir: string | undefined;
	let page: Page;
	beforeAll(async () => {
		({ browser, userDataDir } = await launchHeadlessBrowser({ headless: true }));
		page = await browser.newPage();
	});
	afterAll(async () => {
		await closeLaunchedBrowser({ browser, userDataDir });
	});

	it("keeps internal ARIA bindings out of the page without breaking selectors", async () => {
		await page.goto("data:text/html,<button>Continue</button>");
		await (await page.waitForFunction(mainWorldReady)).dispose();
		const globals = await page.evaluate(() => {
			//!world=main
			return Object.getOwnPropertyNames(globalThis).filter(name => name.includes("ariaQuerySelector"));
		});
		expect(globals).toEqual([]);
		// ARIA selectors still use bindings in the isolated query world.
		const match = await page.waitForSelector("aria/Continue");
		expect(await match?.evaluate(element => element.tagName)).toBe("BUTTON");
	});

	it("rearms a wait started after an earlier main-world wait when the document changes", async () => {
		for (const polling of ["raf", "mutation", 10] as const) {
			await page.goto("data:text/html,<body>Before</body>");
			await (await page.waitForFunction(mainWorldReady)).dispose();
			// Same-turn navigation races the cached utility handle's reuse.
			const pending = page
				.waitForFunction(
					() => {
						//!world=main
						return document.body?.dataset.ready;
					},
					{ polling, timeout: 3_000 },
				)
				.then(
					handle => handle.jsonValue(),
					(error: unknown) => error,
				);
			await page.goto("data:text/html,<body data-ready='after'>After</body>");
			expect(await pending).toBe("after");
		}
		const stale = await page.evaluateHandle(() => {
			//!world=main
			return document.body;
		});
		await page.goto("data:text/html,<body>Replaced</body>");
		const error = await rejectionOf(
			page.waitForFunction(
				element => {
					//!world=main
					return element?.isConnected;
				},
				{ timeout: 1_000 },
				stale,
			),
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).name).toBe("Error");
		expect(String((error as Error).cause)).toContain("Argument should belong to the same JavaScript world");
	});

	it("reads and waits on cmux page text, and keeps empty rendered text empty", async () => {
		// cmux evaluates its scripts in the page; Chromium stands in for the surface.
		const request = async (_method: string, params?: { script?: string }) => ({
			value: await page.evaluate(String(params?.script)),
		});
		const tab = new CmuxTab({ client: { request } as never, surfaceId: "page-text" });
		await page.setContent("<p>Hello <b>page</b></p>");
		expect(await tab.text()).toBe("Hello page");
		expect(await tab.html()).toBe("<p>Hello <b>page</b></p>");
		await tab.waitForText(/^hello page$/i, { timeout: 10_000 });
		await tab.waitForText("hello PAGE", { selector: "p", timeout: 10_000 });
		await page.setContent('<script>var source = "inline";</script><div hidden>secret</div>');
		expect(await tab.text()).toBe("");
	});

	it("survives cross-origin navigation in a raw predicate wait without accepting false predicates", async () => {
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				const { pathname, port } = new URL(request.url);
				const body =
					pathname === "/start"
						? `<button id="unlock" onclick="location.href='http://localhost:${port}/done'">Unlock</button>`
						: "<h1>destination</h1>";
				return new Response(body, { headers: { "content-type": "text/html" } });
			},
		});
		const context = await browser.createBrowserContext();
		try {
			const checkout = await context.newPage();
			await checkout.goto(`http://127.0.0.1:${server.port}/start`);
			const destination = checkout.waitForFunction(() => location.hostname === "localhost", { timeout: 3000 });
			void destination.catch(() => undefined);
			await checkout.click("#unlock");
			await (await destination).dispose();
			expect(await checkout.evaluate(() => location.hostname)).toBe("localhost");
			await expect(
				checkout.waitForFunction(() => location.hostname === "not-this-host", { timeout: 150 }),
			).rejects.toThrow("exceeded");
		} finally {
			await context.close();
			server.stop(true);
		}
	});
});

it("stops a wait whose page context is gone without waiting for a new context", async () => {
	const frame = { client: {}, url: () => "https://example.com/" };
	const world = new IsolatedWorld(frame as never, new TimeoutSettings(), MAIN_WORLD, {} as never);
	const started = Promise.withResolvers<void>();
	const poller = {
		evaluate: async () => {
			started.resolve();
			return world.evaluate(() => undefined);
		},
		evaluateHandle: () => Promise.withResolvers<never>().promise,
		dispose: async () => {},
	};
	const context = Object.assign(new EventEmitter<{ disposed: undefined }>(), {
		evaluate: async () => undefined,
		evaluateHandle: async () => poller,
	});
	world.setContext(context as never);
	const abort = new AbortController();
	const wait = rejectionOf(world.waitForFunction(() => false, { signal: abort.signal }));
	await started.promise;

	// The page closes under the wait, then the search that owned it gives up.
	context.emit("disposed", undefined);
	abort.abort(new Error("search ended"));

	expect(String(await wait)).toContain("search ended");
	expect(world.emitter.listenerCount("context")).toBe(0);
});

it("fails at once when the page closes while its context is being looked up", async () => {
	const frame = { client: {}, url: () => "https://example.com/" };
	const timeouts = new TimeoutSettings();
	timeouts.setDefaultTimeout(500);
	const world = new IsolatedWorld(frame as never, timeouts, MAIN_WORLD, {} as never);
	const lookup = Promise.withResolvers<void>();
	// Added by the repo's Puppeteer patch, so the package types don't list it.
	(world as unknown as { setContextProvider(provider: () => Promise<void>): void }).setContextProvider(
		() => lookup.promise,
	);
	const evaluated = rejectionOf(world.evaluate(() => undefined));

	world[Symbol.dispose]();
	lookup.resolve();

	expect(String(await evaluated)).toContain("Execution context was destroyed");
});

it("keeps Puppeteer source attribution usable when compiled binaries expose one stack frame", () => {
	const stackTraceLimit = Error.stackTraceLimit;
	Error.stackTraceLimit = 1;
	try {
		const sourceUrl = getSourcePuppeteerURLIfAvailable(withSourcePuppeteerURLIfNone("queryAll", () => 1));
		expect(String(sourceUrl)).toStartWith("pptr:queryAll;");
		expect(sourceUrl?.siteString).not.toBe("");
	} finally {
		Error.stackTraceLimit = stackTraceLimit;
	}
});

/** A loadPuppeteer run whose cwd restore throws; exits 0 only when `matches(error)` holds, cwd stayed changed, and a retry rethrows the same error. */
const restoreProbe = (setup: string, matches: string) => `
import { loadPuppeteer } from "./src/tools/browser/launch.ts";
const previousCwd = process.cwd();
const originalCwd = process.cwd;
const originalDefineProperty = Object.defineProperty;
${setup}
Object.defineProperty = (target, property, descriptor) => {
	if (target === process && property === "cwd" && descriptor.value === originalCwd) throw new Error("restore denied");
	return originalDefineProperty(target, property, descriptor);
};
try {
	await loadPuppeteer();
	process.exit(2);
} catch (error) {
	if ((${matches}) && process.cwd() !== previousCwd) {
		try {
			await loadPuppeteer();
			process.exit(3);
		} catch (retryError) {
			if (retryError === error) process.exit(0);
		}
	}
	process.stderr.write(String(error));
	process.exit(1);
}`;

it.each([
	["a restore failure after the import succeeds", "", `error instanceof Error && error.message === "restore denied"`],
	[
		"both import and restore failures",
		`const versionDescriptor = Object.getOwnPropertyDescriptor(process, "version");
Object.defineProperty(process, "version", {
	configurable: versionDescriptor?.configurable,
	enumerable: versionDescriptor?.enumerable,
	get: () => { throw new Error("import denied"); },
});`,
		`error instanceof AggregateError && ["Error: import denied", "Error: restore denied"].every(m => error.errors.map(String).includes(m))`,
	],
])("loadPuppeteer surfaces %s", async (_name, setup, matches) => {
	const child = Bun.spawn([process.execPath, "-e", restoreProbe(setup, matches)], {
		cwd: path.resolve(import.meta.dir, "../.."),
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	expect(exitCode, stderr).toBe(0);
});
