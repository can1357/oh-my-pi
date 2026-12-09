// #8246: settle freezes only session-owned, non-persistent headless tabs.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CmuxKind } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/rpc";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { acquireBrowser, holdBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { BrowserHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	cancelIdleCloseForOwner,
	earliestIdleCloseInMs,
	ensureSpawnedKilledForTest,
	freezeTabsForOwner,
	getTabsMapForTest,
	hasIdleCloseTimerForTest,
	isIdleCloseCandidate,
	releaseIdleTabsForOwner,
	releaseTab,
	releaseTabsForOwner,
	runInTab,
	setTabFrozenForTest,
	unfreezeTabSessionForTest,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { PendingRun, TabSession } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
function makeKind(socketSuffix: string): CmuxKind {
	return { kind: "cmux", socketPath: `/tmp/omp-test-${socketSuffix}.sock`, surface: `surface-${socketSuffix}` };
}

function makeSession(cwd = "/tmp"): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
	} as unknown as ToolSession;
}

let mockSurfaceSeq = 0;

function mockCmuxSocket(): void {
	spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
	spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => undefined);
	spyOn(CmuxSocketClient.prototype, "request").mockImplementation(
		async (method: string): Promise<Record<string, unknown>> => {
			if (method === "browser.open_split") {
				mockSurfaceSeq++;
				return { surface_id: `surface-mock-${mockSurfaceSeq}`, url: "about:blank" };
			}
			if (method === "browser.url.get") return { url: "about:blank" };
			if (method === "browser.snapshot") return { page: { html: "" } };
			if (method === "browser.geometry") return {};
			if (method === "browser.eval") return { value: "" };
			return {};
		},
	);
}

async function drainAllTabs(): Promise<void> {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releasing tabs mutates the map
	for (const name of [...getTabsMapForTest().keys()]) {
		await releaseTab(name, { kill: false }).catch(() => undefined);
	}
}

interface CdpCall {
	method: string;
	params?: unknown;
}

/** Minimal worker-tab double: `_targetId` hits the fast path in target lookup. */
function makeStubTab(
	overrides: Record<string, unknown> = {},
	onSend?: (call: CdpCall) => Promise<void>,
): { tab: TabSession; calls: CdpCall[] } {
	const calls: CdpCall[] = [];
	const session = {
		send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
			const call = { method, params };
			calls.push(call);
			await onSend?.(call);
			return {};
		},
		detach: async (): Promise<void> => undefined,
		// A live renderer: Chromium never reports it crashed.
		once: (): void => undefined,
	};
	const target = {
		_targetId: "stub-target-1",
		createCDPSession: async () => session,
	};
	const tab = {
		name: "stub-tab",
		browser: { browser: { targets: () => [target] } },
		targetId: "stub-target-1",
		backend: "worker",
		state: "alive",
		info: {},
		pending: new Map(),
		kindTag: "headless",
		ownsPage: true,
		ownerSessionId: "session-stub",
		persist: false,
		lastActivityAt: Date.now(),
		frozen: false,
		...overrides,
	} as unknown as TabSession;
	return { tab, calls };
}

describe("browser settle — lifecycle freeze via CDP", () => {
	it("freezes a managed headless tab and resumes it", async () => {
		const { tab, calls } = makeStubTab();

		expect(await setTabFrozenForTest(tab, true)).toBe(true);
		expect(tab.frozen).toBe(true);
		expect(calls.map(call => call.method)).toEqual(["Page.enable", "Page.setWebLifecycleState"]);
		expect(calls[1]?.params).toEqual({ state: "frozen" });
		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(calls).toHaveLength(2);

		expect(await setTabFrozenForTest(tab, false)).toBe(true);
		expect(tab.frozen).toBe(false);
		expect(calls.at(-1)).toEqual({ method: "Page.setWebLifecycleState", params: { state: "active" } });
	});

	it("never touches tabs outside the settle scope", async () => {
		const cases: Array<{ label: string; overrides: Record<string, unknown> }> = [
			{ label: "relay", overrides: { kindTag: "relay" } },
			{ label: "connected", overrides: { kindTag: "connected" } },
			{ label: "spawned", overrides: { kindTag: "spawned" } },
			{ label: "cmux backend", overrides: { backend: "cmux", kindTag: "cmux" } },
			{ label: "persist opt-out", overrides: { persist: true } },
			{ label: "dead tab", overrides: { state: "dead" } },
			{ label: "in-flight run", overrides: { pending: new Map([["run-1", {}]]) } },
		];
		for (const { label, overrides } of cases) {
			const { tab, calls } = makeStubTab(overrides);
			expect(await setTabFrozenForTest(tab, true), label).toBe(false);
			expect(tab.frozen, label).toBe(false);
			expect(calls.length, label).toBe(0);
		}
	});

	it("leaves the tab unfrozen when its target is gone", async () => {
		const { tab, calls } = makeStubTab({
			browser: { browser: { targets: () => [] } },
		});
		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(tab.frozen).toBe(false);
		expect(calls.length).toBe(0);
	});

	it("leaves the tab unfrozen when the protocol call fails", async () => {
		const { tab, calls } = makeStubTab({
			browser: {
				browser: {
					targets: () => [
						{
							_targetId: "stub-target-1",
							createCDPSession: async () => {
								throw new Error("target crashed");
							},
						},
					],
				},
			},
		});
		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(tab.frozen).toBe(false);
		expect(calls.length).toBe(0);
	});
	const lifecycle = "Page.setWebLifecycleState";
	it.each([
		{ change: "start a run", failedUndos: 0 },
		{ change: "opt out", failedUndos: 0 },
		{ change: "start a run", failedUndos: 1 },
		{ change: "start a run", failedUndos: 2 },
	])(
		"backs out of freezing if the tab changes ($change; $failedUndos undo failures)",
		async ({ change, failedUndos }) => {
			const frozenStarted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let lifecycleSends = 0;
			const { tab, calls } = makeStubTab({}, async ({ method }) => {
				if (method !== lifecycle) return;
				if (++lifecycleSends === 1) {
					frozenStarted.resolve();
					await release.promise;
				} else if (lifecycleSends <= 1 + failedUndos) {
					throw new Error("undo failed");
				}
			});
			const freeze = setTabFrozenForTest(tab, true);
			await frozenStarted.promise;
			if (change === "opt out") tab.persist = true;
			else tab.pending.set("run-1", {} as PendingRun);
			release.resolve();

			expect(await freeze).toBe(false);
			expect(tab.frozen).toBe(failedUndos === 2);
			expect(calls).toEqual([
				{ method: "Page.enable", params: undefined },
				{ method: lifecycle, params: { state: "frozen" } },
				...Array.from({ length: failedUndos === 0 ? 1 : 2 }, () => ({
					method: lifecycle,
					params: { state: "active" },
				})),
			]);
		},
	);

	const noTarget = { browser: { browser: { targets: () => [] } } };
	it.each([
		{ reason: "already active", frozen: false, missing: false, refused: false },
		{ reason: "frozen", frozen: true, missing: false, refused: false },
		{ reason: "gone", frozen: true, missing: true, refused: false },
		{ reason: "refused", frozen: true, missing: false, refused: true },
	])("resumes before a run unless the protocol refuses ($reason)", async ({ frozen, missing, refused }) => {
		const { tab, calls } = makeStubTab({ frozen, ...(missing ? noTarget : {}) }, async ({ method }) => {
			if (refused && method === lifecycle) throw new Error("refused");
		});
		expect(await unfreezeTabSessionForTest(tab)).toBe(!refused);
		if (missing || !frozen) expect(calls).toEqual([]);
		else {
			expect(tab.frozen).toBe(refused);
			expect(calls.map(call => call.method)).toEqual(
				refused
					? ["Inspector.enable", "Page.enable", lifecycle, "Page.enable", lifecycle]
					: ["Inspector.enable", "Page.enable", lifecycle],
			);
			expect(calls.at(-1)?.params).toEqual({ state: "active" });
		}
	});

	it.each([
		{ kind: { kind: "headless" } },
		{ kind: { kind: "connected", cdpUrl: "http://x" } },
		{ kind: { kind: "spawned", path: "/x" }, pid: 1, subprocess: { exitCode: 0 } },
		{ kind: { kind: "spawned", path: "/x" }, pid: 1 },
		{ kind: { kind: "spawned", path: "/x" } },
	])("does not kill browsers without a live supervised process: $kind.kind", async browser => {
		await expect(ensureSpawnedKilledForTest(browser as unknown as BrowserHandle)).resolves.toBeUndefined();
	});

	describe("browser settle — idle-close eligibility", () => {
		const NOW = 1_000_000;
		function candidate(overrides: Record<string, unknown> = {}): TabSession {
			return makeStubTab({ lastActivityAt: NOW - 120_000, ...overrides }).tab;
		}

		it("never selects other owners, opt-outs, foreign kinds, dead, or executing tabs", () => {
			const cases: Array<[string, Record<string, unknown>]> = [
				["other owner", { ownerSessionId: "session-other" }],
				["persist opt-out", { persist: true }],
				["relay", { kindTag: "relay" }],
				["connected", { kindTag: "connected" }],
				["spawned", { kindTag: "spawned" }],
				["cmux backend", { backend: "cmux", kindTag: "cmux" }],
				["dead tab", { state: "dead" }],
			];
			for (const [label, overrides] of cases) {
				expect(isIdleCloseCandidate(candidate(overrides), "session-stub", NOW, 60_000), label).toBe(false);
			}
			const executing = candidate();
			executing.pending.set("run-1", {} as unknown as PendingRun);
			expect(isIdleCloseCandidate(executing, "session-stub", NOW, 60_000)).toBe(false);
		});
	});

	describe("browser settle — ownership and bookkeeping", () => {
		afterEach(async () => {
			try {
				await drainAllTabs();
			} finally {
				vi.restoreAllMocks();
			}
		});

		it("acquireTab records persist and activity; reuse preserves persist and refreshes activity", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-bookkeeping"), { cwd: "/tmp" });

			const before = Date.now();
			const first = await acquireTab("settle-book", browser, {
				timeoutMs: 1_000,
				ownerSessionId: "session-A",
				ownerAgentKey: "key-A",
				persist: true,
			});
			expect(first.tab.persist).toBe(true);
			expect(first.tab.frozen).toBe(false);
			expect(first.tab.lastActivityAt).toBeGreaterThanOrEqual(before);
			// Backdate, then reuse from a subagent without persist: the
			// creator's opt-out and ownership survive, the clock refreshes.
			first.tab.lastActivityAt -= 60_000;
			const stale = first.tab.lastActivityAt;
			const second = await acquireTab("settle-book", browser, {
				timeoutMs: 1_000,
				ownerSessionId: "session-B",
				ancestorAgentKeys: ["key-A"],
			});
			expect(second.tab).toBe(first.tab);
			expect(second.created).toBe(false);
			expect(second.tab.ownerSessionId).toBe("session-A");
			expect(second.tab.persist).toBe(true);
			expect(second.tab.lastActivityAt).toBeGreaterThan(stale);
		});

		async function cmux(name: string) {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind(name), { cwd: "/tmp" });
			return {
				browser,
				...(await acquireTab(name, browser, {
					timeoutMs: 1_000,
					ownerSessionId: "session-A",
					ownerAgentKey: "key-A",
				})),
			};
		}

		it("neither freezes nor idle-closes an old non-headless tab", async () => {
			const { tab } = await cmux("settle-cmux");
			tab.lastActivityAt = Date.now() - 3_600_000;
			expect(await freezeTabsForOwner("session-A")).toBe(0);
			expect(await releaseIdleTabsForOwner("session-A", { idleMs: 60_000 })).toBe(0);
			expect(tab).toMatchObject({ frozen: false, state: "alive" });
			expect(getTabsMapForTest().has(tab.name)).toBe(true);
		});

		it("refreshes activity when a run completes", async () => {
			const { tab } = await cmux("settle-done");
			tab.lastActivityAt = Date.now() - 3_600_000;
			const result = await runInTab(tab.name, { code: "return 42;", timeoutMs: 5_000, session: makeSession() });
			expect(result.returnValue).toBe(42);
			expect(tab.lastActivityAt).toBeGreaterThan(Date.now() - 5_000);
		});

		it.each(["frozen", "aborted"])("does not dispatch a %s run", async reason => {
			const { tab } = await cmux("settle-refused");
			tab.frozen = reason === "frozen";
			const run = runInTab(tab.name, {
				code: "return 1;",
				timeoutMs: 5_000,
				session: makeSession(),
				signal: reason === "aborted" ? AbortSignal.abort() : undefined,
			});
			await expect(run).rejects.toThrow(reason === "frozen" ? /could not be resumed/ : ToolAbortError);
			expect(tab.pending.size).toBe(0);
			expect(getTabsMapForTest().has(tab.name)).toBe(true);
		});

		it("contains a tab-worker termination race when an in-flight run is aborted", async () => {
			const name = "settle-terminated-worker";
			const messages: string[] = [];
			const worker = {
				mode: "worker",
				send(message: { type: string }): void {
					messages.push(message.type);
					if (message.type === "abort") {
						throw new DOMException("Worker has been terminated", "InvalidStateError");
					}
				},
				onMessage: (): (() => void) => () => {},
				onError: (): (() => void) => () => {},
				terminate: async (): Promise<void> => undefined,
			};
			const { tab } = makeStubTab({ name, worker });
			getTabsMapForTest().set(name, tab);
			const controller = new AbortController();

			try {
				const run = runInTab(name, {
					code: "await Promise.withResolvers().promise;",
					timeoutMs: 60_000,
					session: makeSession(),
					signal: controller.signal,
				});
				await Promise.resolve();
				expect(messages).toEqual(["run"]);
				const pending = tab.pending.values().next().value;
				expect(pending).toBeDefined();

				controller.abort(new ToolAbortError("cell timeout"));
				pending?.reject(new ToolAbortError("cell timeout"));

				await expect(run).rejects.toThrow("cell timeout");
				expect(messages).toEqual(["run", "abort"]);
			} finally {
				getTabsMapForTest().delete(name);
			}
		});

		it("honors persist only on reuse by the owning session", async () => {
			const { tab, browser } = await cmux("settle-rp");
			// Session B is a subagent of the tab's creator.
			const reuse = (ownerSessionId: string, persist?: boolean) =>
				acquireTab(tab.name, browser, { timeoutMs: 1_000, ownerSessionId, persist, ancestorAgentKeys: ["key-A"] });
			expect((await reuse("session-B", true)).tab.persist).toBe(false);
			expect((await reuse("session-A", true)).tab).toBe(tab);
			expect(tab.persist).toBe(true);
			expect((await reuse("session-B", false)).tab).toMatchObject({ ownerSessionId: "session-A", persist: true });
			expect((await reuse("session-A")).tab.persist).toBe(true);
		});

		it("rejects reuse when the frozen tab cannot resume", async () => {
			const { tab, browser } = await cmux("settle-frozreuse");
			tab.frozen = true;
			await expect(acquireTab(tab.name, browser, { timeoutMs: 1_000, ownerSessionId: "session-A" })).rejects.toThrow(
				/could not be resumed/,
			);
		});

		it("tears down once when two releases race the same tab", async () => {
			let clientCloses = 0;
			const closedSurfaces: string[] = [];
			spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
			spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => {
				clientCloses++;
			});
			spyOn(CmuxSocketClient.prototype, "request").mockImplementation(
				async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
					if (method === "browser.open_split") {
						return { surface_id: `surface-join-${++mockSurfaceSeq}`, url: "about:blank" };
					}
					if (method === "surface.close") {
						closedSurfaces.push(String(params.surface_id ?? ""));
						return {};
					}
					return {};
				},
			);
			// No pre-attached surface: the tab owns its split, so the race
			// below contends over one real teardown.
			const browser = await acquireBrowser(
				{ kind: "cmux", socketPath: "/tmp/omp-test-settle-join.sock" },
				{ cwd: "/tmp" },
			);
			await acquireTab("settle-join", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });

			// Both expressions run their synchronous prefixes in order: the
			// second lookup provably observes the first release in flight,
			// so it must join instead of redoubling teardown.
			const [first, second] = await Promise.all([
				releaseTab("settle-join", { kill: false }),
				releaseTab("settle-join", { kill: false }),
			]);
			expect(first).toBe(true);
			expect(second).toBe(true);
			expect(closedSurfaces.length).toBe(1);
			expect(clientCloses).toBe(1);
			expect(getTabsMapForTest().has("settle-join")).toBe(false);
			expect(await releaseTab("settle-join", { kill: false })).toBe(false);
		});

		it("recreates a tab reused after eviction instead of resurrecting state", async () => {
			mockCmuxSocket();
			// No pre-attached surface: each open mints an owned split, so
			// the two generations land on distinct targets.
			const cmux = await acquireBrowser(
				{ kind: "cmux", socketPath: "/tmp/omp-test-settle-recreate.sock" },
				{ cwd: "/tmp" },
			);
			const first = await acquireTab("settle-gone", cmux, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			expect(await releaseTabsForOwner("session-A", { kill: false })).toBe(1);
			expect(getTabsMapForTest().has("settle-gone")).toBe(false);

			const second = await acquireTab("settle-gone", cmux, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			expect(second.created).toBe(true);
			expect(second.tab.targetId).not.toBe(first.tab.targetId);
			expect(second.tab.frozen).toBe(false);
			expect(second.tab.ownerSessionId).toBe("session-A");
		});

		it("settle is a no-op for unknown owners", async () => {
			expect(await freezeTabsForOwner("session-nobody")).toBe(0);
			expect(await releaseIdleTabsForOwner("session-nobody", { idleMs: 0 })).toBe(0);
			expect(await freezeTabsForOwner("")).toBe(0);
			expect(await releaseIdleTabsForOwner("", { idleMs: 0 })).toBe(0);
		});
	});

	describe("browser settle — idle deadline arithmetic", () => {
		it("returns undefined without an owner, a timeout, or tracked tabs", () => {
			expect(earliestIdleCloseInMs("session-nobody", 60_000)).toBeUndefined();
			expect(earliestIdleCloseInMs("", 60_000)).toBeUndefined();
			expect(earliestIdleCloseInMs("session-nobody", 0)).toBeUndefined();
			expect(earliestIdleCloseInMs("session-nobody", -5)).toBeUndefined();
		});
	});

	describe.skipIf(!CHROMIUM_AVAILABLE)("browser settle — real headless Chromium", () => {
		// One Chromium for these tests, held across them: each closes every tab it opened.
		let browser: BrowserHandle;

		beforeAll(async () => {
			browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
			holdBrowser(browser);
		});

		afterAll(async () => {
			await releaseBrowser(browser, { kill: true });
		});

		afterEach(async () => {
			await drainAllTabs();
		});

		const ownerSessionId = "session-settle-real";
		const open = (name: string, persist?: boolean) =>
			acquireTab(name, browser, { timeoutMs: 30_000, ownerSessionId, persist });
		const reap = () => releaseIdleTabsForOwner(ownerSessionId, { idleMs: 60_000 });
		const age = (tab: TabSession) => {
			tab.lastActivityAt = Date.now() - 3_600_000;
		};

		it.each(["run then sweep", "release while frozen", "reopen with persist"])(
			"handles a frozen Chromium tab: %s",
			async action => {
				const { tab } = await open("settle-real");
				expect(tab.frozen).toBe(false);
				expect(await freezeTabsForOwner(ownerSessionId)).toBe(1);
				expect(tab.frozen).toBe(true);
				if (action === "reopen with persist") {
					const reopened = await open(tab.name, true);
					expect(reopened.created).toBe(false);
					expect(reopened.tab).toBe(tab);
					expect(tab).toMatchObject({ frozen: false, persist: true });
					return;
				}
				if (action === "run then sweep") {
					const result = await runInTab(tab.name, {
						code: "return 42;",
						timeoutMs: 30_000,
						session: makeSession(process.cwd()),
					});
					expect(result.returnValue).toBe(42);
					expect(tab.frozen).toBe(false);
					age(tab);
					expect(await reap()).toBe(1);
				} else expect(await releaseTab(tab.name, { kill: false })).toBe(true);
				expect(getTabsMapForTest().has(tab.name)).toBe(false);
			},
			120_000,
		);

		it("closes a persist tab in omp's own Chromium when its session ends", async () => {
			const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
			if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
			const name = `settle-persist-end-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			await acquireTab(name, browser, {
				url,
				timeoutMs: 30_000,
				ownerSessionId: "session-persist-end",
				persist: true,
			});
			expect(await releaseTabsForOwner("session-persist-end", { kill: true })).toBe(1);
			expect((await browser.browser.pages()).some(page => page.url() === url)).toBe(false);
		}, 120_000);

		it.each(["reuse", "cancel"])(
			"revalidates the idle sweep after %s",
			async action => {
				const a = (await open("settle-a")).tab;
				const b = (await open("settle-b")).tab;
				age(a);
				if (action === "reuse") age(b);
				const closing = reap();
				if (action === "reuse") {
					// Reuse refreshes b before the sweep's first teardown completes.
					await open(b.name);
				} else cancelIdleCloseForOwner(ownerSessionId);
				expect(await closing).toBe(1);
				expect(getTabsMapForTest().has(a.name)).toBe(false);
				expect(getTabsMapForTest().has(b.name)).toBe(true);
				if (action === "cancel") expect(hasIdleCloseTimerForTest(ownerSessionId)).toBe(false);
			},
			120_000,
		);
	});
});
