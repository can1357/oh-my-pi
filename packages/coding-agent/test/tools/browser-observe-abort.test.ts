import { describe, expect, it, vi } from "bun:test";
import { DownloadManager, type BrowserDownload } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import * as interactions from "@oh-my-pi/pi-coding-agent/tools/browser/interactions";
import {
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	removeUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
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

type RunResult = Extract<WorkerOutbound, { type: "result" }>;

type WorkerHarness = {
	receive(message: WorkerInbound | WorkerOutbound): void;
	run(id: string, code: string, timeoutMs?: number): Promise<RunResult>;
};

/** Run a body against an inline worker and always close its browser and transport. */
async function withWorker(body: (worker: WorkerHarness) => Promise<void>): Promise<void> {
	const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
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
		receive({
			type: "init",
			payload: {
				mode: "headless",
				browserWSEndpoint: wsEndpoint,
				safeDir: getPuppeteerDir(),
				uploadDir: `${userDataDir}/uploads`,
			},
		});
		const initialized = await ready.promise;
		if (initialized.type === "init-failed") throw new Error(initialized.error.message);
		if (initialized.type !== "ready") throw new Error("Browser worker initialization failed");
		await body({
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
		await closeLaunchedBrowser({ browser, userDataDir });
		if (userDataDir) await removeUserDataDir(userDataDir);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser operation cancellation", () => {
	it("stops the viewport node walk and releases a handle that resolves after abort", async () => {
		const channelKey = `__omp_observe_abort_${crypto.randomUUID()}`;
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const secondEntered = Promise.withResolvers<void>();
		const elementDisposed = Promise.withResolvers<void>();
		const channel = {
			firstEntered,
			releaseFirst,
			secondEntered,
			elementDisposed,
			secondCount: 0,
			intersectionCount: 0,
		};
		const processRecord = process as unknown as Record<string, unknown>;
		processRecord[channelKey] = channel;
		try {
			await withWorker(async worker => {
				try {
					const setup = await worker.run("setup", `await page.goto(${JSON.stringify(PAGE)});`);
					if (!setup.ok) throw new Error(setup.error.message);
					const observing = worker.run(
						"observe",
						`
							const channel = process[${JSON.stringify(channelKey)}];
							const realm = page.mainFrame().mainRealm();
							let resolutions = 0;
							realm.adoptBackendNode = async backendNodeId => {
								resolutions++;
								if (resolutions === 1) {
									channel.firstEntered.resolve();
									await channel.releaseFirst.promise;
								} else if (resolutions === 2) {
									channel.secondCount++;
									channel.secondEntered.resolve();
								}
								const element = {
									asElement() { return this; },
									isIntersectingViewport: async () => {
										channel.intersectionCount++;
										return true;
									},
									dispose: async () => { channel.elementDisposed.resolve(); },
								};
								return {
									evaluateHandle: async () => element,
									dispose: async () => {},
								};
							};
							await tab.observe({ viewportOnly: true });
						`,
					);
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
					releaseFirst.resolve();

					const winner = await Promise.race([
						elementDisposed.promise.then(() => "disposed" as const),
						secondEntered.promise.then(() => "second" as const),
					]);
					expect(winner).toBe("disposed");
					const result = await observing;
					expect(result.ok).toBe(false);
					expect(channel.secondCount).toBe(0);
					expect(channel.intersectionCount).toBe(0);
				} finally {
					releaseFirst.resolve();
				}
			});
		} finally {
			delete processRecord[channelKey];
		}
	}, 45_000);

	it("stops before registering nodes when cancellation lands between snapshot and walk", async () => {
		const channelKey = `__omp_observe_guard_${crypto.randomUUID()}`;
		const opTimeout = new AbortController();
		const processRecord = process as unknown as Record<string, unknown>;
		processRecord[channelKey] = {
			abort: () => opTimeout.abort(new DOMException("Timed out", "TimeoutError")),
		};
		try {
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
				try {
					const result = await worker.run(
						"observe-guard",
						`
							const channel = process[${JSON.stringify(channelKey)}];
							const snapshot = page.accessibility.snapshot.bind(page.accessibility);
							page.accessibility.snapshot = async (...args) => {
								const tree = await snapshot(...args);
								if (tree) {
									const children = tree.children;
									let first = true;
									Object.defineProperty(tree, "children", {
										configurable: true,
										get() {
											if (first) {
												first = false;
												channel.abort();
											}
											return children;
										},
									});
								}
								return tree;
							};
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
					timeoutSpy.mockRestore();
				}
			});
		} finally {
			delete processRecord[channelKey];
		}
	}, 45_000);

	it("rejects a raced helper when its own deadline aborts", async () => {
		const channelKey = `__omp_raced_abort_${crypto.randomUUID()}`;
		const started = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		const opTimeout = new AbortController();
		const processRecord = process as unknown as Record<string, unknown>;
		processRecord[channelKey] = { started, late };
		try {
			await withWorker(async worker => {
				const setup = await worker.run(
					"setup",
					`await page.goto(${JSON.stringify(PAGE)}); return await tab.ariaSnapshot();`,
				);
				if (!setup.ok) throw new Error(setup.error.message);
				const ref = /- button[^\n]*\[ref=(e\d+)\]/.exec(String(setup.payload.returnValue))?.[1];
				if (!ref) throw new Error("Expected the fixture to expose a button ref");
				const hoverSpy = vi.spyOn(interactions, "hoverElement").mockResolvedValue(undefined);
				const originalTimeout = AbortSignal.timeout;
				let intercepted = false;
				const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
					if (!intercepted && ms === 4_000) {
						intercepted = true;
						return opTimeout.signal;
					}
					return originalTimeout(ms);
				});
				try {
					const pending = worker.run(
						"raced",
						`
							const channel = process[${JSON.stringify(channelKey)}];
							const rawPage = page.mainFrame().page();
							const evaluateHandle = rawPage.evaluateHandle.bind(rawPage);
							let held = true;
							rawPage.evaluateHandle = (...args) => {
								if (held && args[1] === ${JSON.stringify(ref)}) {
									held = false;
									channel.started.resolve();
									return channel.late.promise.then(() => evaluateHandle(...args));
								}
								return evaluateHandle(...args);
							};
							return await tab.hover(${JSON.stringify(ref)});
						`,
						5_000,
					);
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
					late.resolve();
					const result = await pending;
					expect(result.ok).toBe(false);
					if (!result.ok) expect(result.error.message).toContain(`tab.hover("${ref}") timed out after 4000ms`);
				} finally {
					late.resolve();
					hoverSpy.mockRestore();
					timeoutSpy.mockRestore();
				}
			});
		} finally {
			delete processRecord[channelKey];
		}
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
				const pending = worker.run("wait", "return await tab.waitForDownload({ timeout: 1000 });");
				await waitStarted.promise;
				opTimeout.abort(new DOMException("Timed out", "TimeoutError"));
				waitRelease.resolve(DOWNLOAD);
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
});
