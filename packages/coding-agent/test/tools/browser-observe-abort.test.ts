import { afterEach, describe, expect, it, vi } from "bun:test";
import { DownloadManager, type BrowserDownload } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import type { Browser, Page } from "puppeteer-core";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const PAGE = `data:text/html,${encodeURIComponent("<button>First</button><button>Second</button>")}`;
const DOWNLOAD: BrowserDownload = {
	path: "",
	suggestedFilename: "test-token",
	filename: "test-token",
	url: "test-token",
	finalUrl: "test-token",
	mimeType: "text/plain",
	bytes: 0,
	state: "complete",
};

afterEach(() => {
	vi.restoreAllMocks();
});

type RunResult = Extract<WorkerOutbound, { type: "result" }>;

type WorkerHarness = {
	page: Page;
	receive(message: WorkerInbound | WorkerOutbound): void;
	run(id: string, code: string, timeoutMs?: number): Promise<RunResult>;
};

/** Run a body against an inline worker and always close its browser and transport. */
async function withWorker(body: (worker: WorkerHarness) => Promise<void>): Promise<void> {
	const { browser, wsEndpoint, userDataDir } = await launch.launchHeadlessBrowser({ headless: true });
	const ready = Promise.withResolvers<WorkerOutbound>();
	const closed = Promise.withResolvers<void>();
	const resultResolvers = new Map<string, (result: RunResult) => void>();
	let receive: (message: WorkerInbound | WorkerOutbound) => void = () => {
		throw new Error("Worker transport is not initialized");
	};
	new WorkerCore(
		{
			send(message) {
				if (message.type === "ready" || message.type === "init-failed") ready.resolve(message);
				if (message.type === "result") {
					const resolve = resultResolvers.get(message.id);
					if (resolve) {
						resultResolvers.delete(message.id);
						resolve(message);
					}
				}
			},
			onMessage(handler) {
				receive = handler;
				return () => {};
			},
			close() {
				closed.resolve();
			},
		},
		false,
	);
	try {
		if (!userDataDir) throw new Error("Expected an isolated browser profile");
		let workerBrowser: Browser | undefined;
		const originalConnect = launch.connectPuppeteer;
		const connectSpy = vi.spyOn(launch, "connectPuppeteer").mockImplementation(async (puppeteer, options) => {
			const connected = await originalConnect(puppeteer, options);
			workerBrowser = connected;
			return connected;
		});
		let initialized: WorkerOutbound;
		try {
			receive({
				type: "init",
				payload: {
					mode: "headless",
					browserWSEndpoint: wsEndpoint,
					safeDir: getPuppeteerDir(),
					uploadDir: `${userDataDir}/uploads`,
				},
			});
			initialized = await ready.promise;
		} finally {
			connectSpy.mockRestore();
		}
		if (initialized.type === "init-failed") throw new Error(initialized.error.message);
		if (initialized.type !== "ready") throw new Error("Browser worker initialization failed");
		let workerPage: Page | undefined;
		for (const candidate of workerBrowser ? await workerBrowser.pages() : []) {
			if ((await launch.targetIdForTarget(candidate.target())) === initialized.info.targetId) {
				workerPage = candidate;
				break;
			}
		}
		if (!workerPage) throw new Error("Expected initialized worker page");
		await body({
			page: workerPage,
			receive,
			run(id, code, timeoutMs = 30_000) {
				const result = Promise.withResolvers<RunResult>();
				resultResolvers.set(id, result.resolve);
				receive({ type: "run", id, name: id, code, timeoutMs, session: { cwd: process.cwd() } });
				return result.promise;
			},
		});
	} finally {
		receive({ type: "close" });
		await closed.promise;
		await launch.closeLaunchedBrowser({ browser, userDataDir });
		if (userDataDir) await launch.removeUserDataDir(userDataDir);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser operation cancellation", () => {
	it("stops the viewport node walk and releases a handle that resolves after abort", async () => {
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const adoptedDisposed = Promise.withResolvers<void>();
		let resolutions = 0;
		let secondCount = 0;
		await withWorker(async worker => {
			const setup = await worker.run("setup", `await page.goto(${JSON.stringify(PAGE)});`);
			if (!setup.ok) throw new Error(setup.error.message);
			const realm = worker.page.mainFrame().mainRealm();
			const adoptBackendNode = realm.adoptBackendNode.bind(realm);
			const evaluatedHandles: Array<{ mock: { calls: unknown[][] } }> = [];
			const adoptSpy = vi.spyOn(realm, "adoptBackendNode").mockImplementation(async backendNodeId => {
				resolutions++;
				if (resolutions === 1) {
					firstEntered.resolve();
					await releaseFirst.promise;
				} else if (resolutions === 2) {
					secondCount++;
				}
				const adopted = await adoptBackendNode(backendNodeId);
				evaluatedHandles.push(vi.spyOn(adopted, "evaluateHandle"));
				const dispose = adopted.dispose.bind(adopted);
				vi.spyOn(adopted, "dispose").mockImplementation(async () => {
					await dispose();
					adoptedDisposed.resolve();
				});
				return adopted;
			});
			try {
				const observing = worker.run("observe", "await tab.observe({ viewportOnly: true });");
				const early = await Promise.race([
					firstEntered.promise.then(() => "entered" as const),
					observing.then(result => ({ result }) as const),
				]);
				if (typeof early !== "string") {
					throw new Error(
						`Observation ended before resolving a node: ${early.result.ok ? "success" : early.result.error.message}`,
					);
				}
				worker.receive({ type: "abort", id: "observe" });
				const result = await observing;
				expect(result.ok).toBe(false);
				expect(secondCount).toBe(0);

				releaseFirst.resolve();
				await adoptedDisposed.promise;
				expect(resolutions).toBe(1);
				expect(secondCount).toBe(0);
				expect(evaluatedHandles).toHaveLength(1);
				expect(evaluatedHandles[0]?.mock.calls).toHaveLength(0);
			} finally {
				releaseFirst.resolve();
				adoptSpy.mockRestore();
			}
		});
	}, 45_000);

	it("stops before registering nodes when cancellation lands between snapshot and walk", async () => {
		const opTimeout = new AbortController();
		await withWorker(async worker => {
			const setup = await worker.run("setup", `await page.goto(${JSON.stringify(PAGE)});`);
			if (!setup.ok) throw new Error(setup.error.message);
			const originalTimeout = AbortSignal.timeout;
			let intercepted = false;
			const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
				if (!intercepted && ms === 4_000) {
					intercepted = true;
					return opTimeout.signal;
				}
				return originalTimeout(ms);
			});
			const snapshot = worker.page.accessibility.snapshot.bind(worker.page.accessibility);
			const snapshotSpy = vi.spyOn(worker.page.accessibility, "snapshot").mockImplementation(async options => {
				const tree = await snapshot(options);
				if (tree) {
					const children = tree.children;
					let first = true;
					Object.defineProperty(tree, "children", {
						configurable: true,
						get() {
							if (first) {
								first = false;
								opTimeout.abort(new DOMException("Timed out", "TimeoutError"));
							}
							return children;
						},
					});
				}
				return tree;
			});
			try {
				const result = await worker.run(
					"observe-guard",
					`
						try {
							await tab.observe({ compact: true });
						} catch {}
						try {
							await tab.id(1);
							return "registered";
						} catch {
							return "missing";
						}
					`,
					5_000,
				);
				expect(result.ok).toBe(true);
				if (result.ok) expect(result.payload.returnValue).toBe("missing");
			} finally {
				snapshotSpy.mockRestore();
				timeoutSpy.mockRestore();
			}
		});
	}, 45_000);

	it("rejects a raced helper when its own deadline aborts", async () => {
		const started = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		const opTimeout = new AbortController();
		await withWorker(async worker => {
			const setup = await worker.run(
				"setup",
				`await page.goto(${JSON.stringify(PAGE)}); return await tab.ariaSnapshot();`,
			);
			if (!setup.ok) throw new Error(setup.error.message);
			const ref = /- button[^\n]*\[ref=(e\d+)\]/.exec(String(setup.payload.returnValue))?.[1];
			if (!ref) throw new Error("Expected the fixture to expose a button ref");
			const originalTimeout = AbortSignal.timeout;
			let intercepted = false;
			const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
				if (!intercepted && ms === 1_000) {
					intercepted = true;
					return opTimeout.signal;
				}
				return originalTimeout(ms);
			});
			const evaluateHandle = worker.page.evaluateHandle.bind(worker.page);
			let held = true;
			const evaluateSpy = vi
				.spyOn(worker.page, "evaluateHandle")
				.mockImplementation(async (pageFunction, ...args) => {
					if (held && args[0] === ref) {
						held = false;
						started.resolve();
						await late.promise;
					}
					return await evaluateHandle(pageFunction, ...args);
				});
			try {
				const pending = worker.run("raced", `return await tab.hover(${JSON.stringify(ref)});`, 2_000);
				const early = await Promise.race([
					started.promise.then(() => "started" as const),
					pending.then(result => ({ result }) as const),
				]);
				if (typeof early !== "string") {
					throw new Error(
						`Hover ended before its element read: ${early.result.ok ? "success" : early.result.error.message}`,
					);
				}
				opTimeout.abort(new DOMException("Timed out", "TimeoutError"));
				const result = await pending;
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error.message).toContain(`tab.hover("${ref}") timed out after 1000ms`);
			} finally {
				late.resolve();
				evaluateSpy.mockRestore();
				timeoutSpy.mockRestore();
			}
		});
	}, 45_000);

	it("rejects a direct helper when its own deadline aborts", async () => {
		await withWorker(async worker => {
			const waitStarted = Promise.withResolvers<void>();
			const waitRelease = Promise.withResolvers<BrowserDownload>();
			const waitSpy = vi.spyOn(DownloadManager.prototype, "wait").mockImplementation(() => {
				waitStarted.resolve();
				return waitRelease.promise;
			});
			const opTimeout = new AbortController();
			const originalTimeout = AbortSignal.timeout;
			const timeoutSpy = vi
				.spyOn(AbortSignal, "timeout")
				.mockImplementation(ms => (ms === 1_000 ? opTimeout.signal : originalTimeout(ms)));
			try {
				const pending = worker.run("wait", "return await tab.waitForDownload({ timeout: 1000 });", 2_500);
				await waitStarted.promise;
				opTimeout.abort(new DOMException("Timed out", "TimeoutError"));
				const result = await pending;
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error.message).toContain("tab.waitForDownload() timed out after 1000ms");
			} finally {
				waitRelease.resolve(DOWNLOAD);
				waitSpy.mockRestore();
				timeoutSpy.mockRestore();
			}
		});
	}, 45_000);

	it("preserves action refusal diagnostics and finishes guarded-handle invalidation before rejecting", async () => {
		const hiddenPage = `data:text/html,${encodeURIComponent('<button id="hidden" style="display:none">Hidden</button><button id="go">Go</button>')}`;
		await withWorker(async worker => {
			const setup = await worker.run("setup", `await page.goto(${JSON.stringify(hiddenPage)});`);
			if (!setup.ok) throw new Error(setup.error.message);
			const result = await worker.run(
				"diagnostics",
				`
					await tab.observe();
					const hidden = await tab.waitForSelector("#hidden");
					const message = action =>
						action().then(
							() => "resolved",
							err => (err instanceof Error ? err.message : String(err)),
						);
					const [selectorError, handleError] = await Promise.all([
						message(() => tab.hover("#hidden")),
						message(() => hidden.hover()),
					]);
					const retryError = await message(() => hidden.hover());
					const cacheError = await message(() => tab.id(1));
					return { selectorError, handleError, retryError, cacheError };
				`,
				1_400,
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.payload.returnValue).toEqual({
				selectorError: expect.stringContaining(
					"never became clickable (last check: display:none; selector matches 1 element(s))",
				),
				handleError: expect.stringContaining("never became clickable (last check: display:none)"),
				retryError: expect.stringContaining("this handle was invalidated after handle.hover() timed out"),
				cacheError: expect.stringContaining("Unknown element id 1"),
			});
		});
	}, 45_000);
});
