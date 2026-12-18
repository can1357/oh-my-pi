/**
 * Regression tests for issue #10022: the project-shared broker-owned Chromium retained page targets of
 * omp processes that ended abnormally. `orphan-registry` records ownership durably and reaps targets
 * whose owning process is gone.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	closeCdpTarget,
	closeSharedTargetUntilGone,
	collectOrphanTargets,
	forgetSharedTarget,
	markSharedTargetUnclosed,
	reapOrphanSharedTargets,
	recordSharedTarget,
	resetOrphanRegistryForTest,
	retryUnclosedSharedTargets,
	type SharedTargetScope,
} from "@oh-my-pi/pi-coding-agent/tools/browser/orphan-registry";
import { getDaemonRuntimeDir } from "@oh-my-pi/pi-utils";
import type { Browser } from "puppeteer-core";

/** Unique per-test scope so registry dirs never collide across the suite. */
function makeScope(): SharedTargetScope {
	const scope = {
		projectDir: path.join("/tmp", `omp-orphan-test-${crypto.randomUUID()}`),
		daemonName: "omp.browser.headless",
	};
	scopes.push(scope);
	return scope;
}

function ownerFile(scope: SharedTargetScope, pid = process.pid): string {
	return path.join(getDaemonRuntimeDir(scope.projectDir), `${scope.daemonName}.targets`, `${pid}.json`);
}

async function writeOwnershipFile(
	scope: SharedTargetScope,
	record: { pid: number; updatedAt: number; targets: string[] },
): Promise<void> {
	await Bun.write(ownerFile(scope, record.pid), JSON.stringify(record));
}

const readTargets = async (scope: SharedTargetScope) =>
	((await Bun.file(ownerFile(scope)).json()) as { targets: string[] }).targets.sort();

/** A pid that has been spawned and reaped, so `kill(pid, 0)` reports ESRCH. */
async function deadPid(): Promise<number> {
	// Bun's own executable is the only binary guaranteed on every platform (`true` is absent on Windows).
	const proc = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	return proc.pid;
}

/** Fake Chromium behind a puppeteer `Browser` stub; `targets` is Chromium's own view. */
interface FakeChromium {
	browser: Browser;
	/** Target ids Chromium still lists in `Target.getTargets`. */
	targets: Set<string>;
	/**
	 * Leave puppeteer as overlapping browser-target sessions do (puppeteer#15750): the connection
	 * stays up, but `browser.target()` throws `Browser target is not found` from then on.
	 */
	loseBrowserTarget(): void;
	/** Drop the connection: puppeteer then reports `connected: false` and rejects every send. */
	disconnect(): void;
}

/**
 * Chromium answers each close of a listed target with `success: true` and emits
 * `Target.targetDestroyed` when it drops one. A target survives its first `linger`
 * sends; `rejectClose` ids reject every close (yet still go); `silentDestroy` ids go
 * without the event; the first `hangClose` sends never answer; each send waits for
 * `stall`, called as it is written (a frozen Chromium). Puppeteer's own view
 * (`targets()`) is always empty, so confirming through it would be wrong. Two
 * `browser.target().createCDPSession()` calls in flight at once lose the browser
 * target for the rest of the connection, as in puppeteer#15750.
 */
function makeChromium(
	opts: {
		targets?: string[];
		linger?: Record<string, number>;
		rejectClose?: ReadonlySet<string>;
		silentDestroy?: ReadonlySet<string>;
		hangClose?: Record<string, number>;
		onCloseSend?: (targetId: string) => void;
		stall?: (method: string) => Promise<void>;
	} = {},
): FakeChromium {
	let connected = true;
	let browserTargetLost = false;
	let sessionsAttaching = 0;
	const closeSends = new Map<string, number>();
	const chromium: FakeChromium = {
		browser: undefined as unknown as Browser,
		targets: new Set(opts.targets ?? []),
		disconnect: () => {
			connected = false;
		},
		loseBrowserTarget: () => {
			browserTargetLost = true;
		},
	};
	const destroyedHandlers = new Set<(event: { targetId: string }) => void>();
	const connection = {
		send: async (method: string, params?: { targetId: string }) => {
			if (!connected) throw new Error("Protocol error: Connection closed.");
			await opts.stall?.(method);
			if (method === "Target.getTargets") {
				return { targetInfos: [...chromium.targets].map(targetId => ({ targetId, type: "page" })) };
			}
			if (method !== "Target.closeTarget" || !params) throw new Error(`Unexpected ${method}`);
			const { targetId } = params;
			const sends = (closeSends.get(targetId) ?? 0) + 1;
			closeSends.set(targetId, sends);
			opts.onCloseSend?.(targetId);
			if (sends <= (opts.hangClose?.[targetId] ?? 0)) return await new Promise<never>(() => {});
			if (!chromium.targets.has(targetId)) throw new Error("No target with given id found");
			if (sends > (opts.linger?.[targetId] ?? 0)) {
				chromium.targets.delete(targetId);
				if (!opts.silentDestroy?.has(targetId)) {
					queueMicrotask(() => {
						for (const handler of destroyedHandlers) handler({ targetId });
					});
				}
			}
			if (opts.rejectClose?.has(targetId)) throw new Error("Session closed");
			return { success: true };
		},
		on: (_event: string, handler: (event: { targetId: string }) => void) => destroyedHandlers.add(handler),
		off: (_event: string, handler: (event: { targetId: string }) => void) => destroyedHandlers.delete(handler),
		createSession: async () => {
			throw new Error("closes must not attach to targets");
		},
	};
	const session = {
		send: async (method: string, params?: { targetId: string }) =>
			method === "Target.setDiscoverTargets" ? {} : await connection.send(method, params),
		on: connection.on,
		off: connection.off,
		detach: async () => undefined,
	};
	const browserTarget = {
		createCDPSession: async () => {
			if (++sessionsAttaching > 1) browserTargetLost = true;
			try {
				await Promise.resolve(); // the attach round-trip
			} finally {
				sessionsAttaching--;
			}
			return session;
		},
	};
	chromium.browser = {
		get connected() {
			return connected;
		},
		_connection: connection,
		target: () => {
			if (browserTargetLost) throw new Error("Browser target is not found");
			return browserTarget;
		},
		targets: () => [],
		disconnect: () => chromium.disconnect(),
	} as unknown as Browser;
	return chromium;
}

/** Fast close bounds for tests; the production defaults are seconds. */
const FAST = { intervalMs: 20, budgetMs: 2_000 };

const scopes: SharedTargetScope[] = [];

afterEach(async () => {
	resetOrphanRegistryForTest();
	for (const scope of scopes.splice(0)) {
		await fs.rm(getDaemonRuntimeDir(scope.projectDir), { recursive: true, force: true }).catch(() => undefined);
	}
});

describe("orphan-registry — ownership scan", () => {
	it("collects a dead owner's targets past the grace window and leaves a live owner's untouched", async () => {
		const scope = makeScope();
		const dead = await deadPid();
		const live = 424242; // treated as alive by the injected probe below
		await writeOwnershipFile(scope, { pid: dead, updatedAt: 100_000, targets: ["dead-a", "dead-b"] });
		await writeOwnershipFile(scope, { pid: live, updatedAt: 0, targets: ["live-a"] });
		const scan = (now: number) =>
			collectOrphanTargets(scope, { now: () => now, isAlive: pid => pid === live, graceMs: 15_000 });

		expect((await scan(105_000)).owners).toEqual([]);
		expect((await scan(130_000)).owners).toEqual([
			{ file: ownerFile(scope, dead), pid: dead, updatedAt: 100_000, targetIds: ["dead-a", "dead-b"] },
		]);
	});

	it("never reaps this process's own targets, and forgets them one by one", async () => {
		const scope = makeScope();
		await recordSharedTarget(scope, "mine-1");
		await recordSharedTarget(scope, "mine-2");
		expect(await readTargets(scope)).toEqual(["mine-1", "mine-2"]);
		// A scan, even with everything else forced dead, skips our own file.
		expect((await collectOrphanTargets(scope, { now: () => 10_000_000, isAlive: () => false })).owners).toEqual([]);

		await forgetSharedTarget(scope, "mine-1");
		expect(await readTargets(scope)).toEqual(["mine-2"]);
		await forgetSharedTarget(scope, "mine-2");
		expect(await Bun.file(ownerFile(scope)).exists()).toBe(false);
	});
});

describe("orphan-registry — closeSharedTargetUntilGone", () => {
	it("confirms concurrent closes only once Chromium stops listing each target, and keeps the browser target", async () => {
		// Concurrent browser-target sessions made puppeteer 25.3.0 drop the browser target,
		// so every later web search failed with `Browser target is not found`.
		const chromium = makeChromium({
			targets: ["plain", "lingering", "rejected", "hung", "quiet"],
			// `success: true` twice while the page stays open.
			linger: { lingering: 2, rejected: 1 },
			// Every reply is an error, though the second send closes it.
			rejectClose: new Set(["rejected"]),
			// The first send never answers.
			hangClose: { hung: 1 },
			// Goes without `Target.targetDestroyed`.
			silentDestroy: new Set(["quiet"]),
		});
		const ids = [...chromium.targets];

		const results = await Promise.all(ids.map(id => closeSharedTargetUntilGone(chromium.browser, id, FAST)));

		expect(results).toEqual(ids.map(() => true));
		expect([...chromium.targets]).toEqual([]);
		expect(() => chromium.browser.target()).not.toThrow();
	});

	it("returns false within its budget while Chromium keeps listing the target", async () => {
		const chromium = makeChromium({ targets: ["stuck"], linger: { stuck: Infinity } });
		const started = performance.now();

		expect(await closeSharedTargetUntilGone(chromium.browser, "stuck", { intervalMs: 20, budgetMs: 150 })).toBe(
			false,
		);

		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it("stops as soon as the connection drops instead of spinning to its budget", async () => {
		const chromium: FakeChromium = makeChromium({
			targets: ["stuck"],
			linger: { stuck: Infinity },
			onCloseSend: () => chromium.disconnect(),
		});
		const started = performance.now();

		expect(await closeSharedTargetUntilGone(chromium.browser, "stuck", { intervalMs: 20, budgetMs: 60_000 })).toBe(
			false,
		);

		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it("writes the close while Chromium is stalled, so it lands once Chromium resumes", async () => {
		// Replies outlasting the round must not skip the close: a frozen Chromium then never gets one.
		const stall = Promise.withResolvers<void>();
		const secondRound = Promise.withResolvers<void>();
		let closeSends = 0;
		let listings = 0;
		const chromium = makeChromium({
			targets: ["frozen"],
			stall: method => {
				if (method === "Target.closeTarget") closeSends++;
				else if (++listings === 2) secondRound.resolve();
				return stall.promise;
			},
		});

		const closing = closeSharedTargetUntilGone(chromium.browser, "frozen", FAST);
		// A whole round went by unanswered.
		await secondRound.promise;
		expect(closeSends).toBeGreaterThan(0);
		stall.resolve();

		expect(await closing).toBe(true);
		expect([...chromium.targets]).toEqual([]);
	});
});

describe("orphan-registry — closeCdpTarget", () => {
	it("confirms concurrent closes, of open and already-gone targets, and keeps the browser target", async () => {
		// Each close attaching its own session made puppeteer lose the browser target, so
		// closing tabs together broke every later web search with `Browser target is not found`.
		const chromium = makeChromium({ targets: ["a", "b", "c"] });
		const ids = ["a", "b", "c", "gone"];

		const results = await Promise.all(ids.map(id => closeCdpTarget(chromium.browser, id)));

		expect(results).toEqual(ids.map(() => true));
		expect([...chromium.targets]).toEqual([]);
		expect(() => chromium.browser.target()).not.toThrow();
	});
});

describe("orphan-registry — retryUnclosedSharedTargets", () => {
	it("also closes ids marked while the shared run is busy, for searches that joined it", async () => {
		const scope = makeScope();
		await recordSharedTarget(scope, "a");
		await recordSharedTarget(scope, "b");
		markSharedTargetUnclosed(scope, "a");
		let joined: Promise<number> | undefined;
		const chromium = makeChromium({
			targets: ["a", "b"],
			// While the run closes "a", another search fails to close "b", then joins the run.
			onCloseSend: id => {
				if (id !== "a" || joined) return;
				markSharedTargetUnclosed(scope, "b");
				joined = retryUnclosedSharedTargets(chromium.browser, scope);
			},
		});

		expect(await retryUnclosedSharedTargets(chromium.browser, scope)).toBe(2);
		expect(await joined).toBe(2);
		expect([...chromium.targets]).toEqual([]);
		expect(await Bun.file(ownerFile(scope)).exists()).toBe(false);
	});
});

describe("orphan-registry — reap", () => {
	it("closes a dead owner's targets, even after puppeteer lost the browser target, and deletes its file", async () => {
		// The reap runs unawaited on attach: a browser-target session here rejected and exited omp.
		const scope = makeScope();
		const dead = await deadPid();
		await writeOwnershipFile(scope, { pid: dead, updatedAt: Date.now() - 60_000, targets: ["orphan-1", "orphan-2"] });
		const chromium = makeChromium({ targets: ["orphan-1", "orphan-2"] });
		chromium.loseBrowserTarget();

		expect(await reapOrphanSharedTargets(chromium.browser, scope)).toBe(2);
		expect([...chromium.targets]).toEqual([]);
		expect(await Bun.file(ownerFile(scope, dead)).exists()).toBe(false);
	});

	it("retains transient CDP failures and retries them on the next reap", async () => {
		const scope = makeScope();
		const dead = await deadPid();
		const updatedAt = Date.now() - 60_000;
		await writeOwnershipFile(scope, { pid: dead, updatedAt, targets: ["closed-now", "retry-later"] });
		const failing = makeChromium({
			targets: ["closed-now", "retry-later"],
			rejectClose: new Set(["retry-later"]),
			linger: { "retry-later": Infinity },
		});

		expect(await reapOrphanSharedTargets(failing.browser, scope)).toBe(1);
		expect([...failing.targets]).toEqual(["retry-later"]);
		expect(await Bun.file(ownerFile(scope, dead)).json()).toEqual({ pid: dead, updatedAt, targets: ["retry-later"] });

		const retry = makeChromium({ targets: ["retry-later"] });
		expect(await reapOrphanSharedTargets(retry.browser, scope)).toBe(1);
		expect([...retry.targets]).toEqual([]);
		expect(await Bun.file(ownerFile(scope, dead)).exists()).toBe(false);
	});
});
