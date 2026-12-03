/**
 * Regression tests for issue #3963: the browser tool leaks Chromium/Puppeteer
 * resources at two termination boundaries.
 *
 * 1. An aborted `open` observes abort only in its `untilAborted` wrapper — the
 *    inner launch resolves in the background and `acquireBrowser` publishes
 *    the handle unconditionally, leaving a live browser at refCount:0 with no
 *    tab holding it. `releaseAllTabs` walks tabs, not browsers, so nothing
 *    ever reaps it.
 * 2. Browser + tab state lives in module-global maps. `AgentSession.dispose()`
 *    walks jobs, eval kernels, provider sessions, and MCP, but has no browser
 *    teardown hook, so any tabs the session opened outlive the session.
 *
 * The tests below cover both by driving `acquireBrowser` / `acquireTab` /
 * `releaseTabsForOwner` directly, with `CmuxSocketClient` prototype methods
 * spied so no real cmux socket / puppeteer process is needed.
 */

import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { CmuxKind } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/rpc";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { acquireBrowser, getBrowsersMapForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	releaseTabsForOwner,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { browserHarness, resultText, toolSession } from "../helpers/Ucodingagen5";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

function mockCmuxClient(close?: () => Promise<Record<string, unknown>>) {
	let openCount = 0;
	const connect = spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
	const disconnect = spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => undefined);
	spyOn(CmuxSocketClient.prototype, "request").mockImplementation(async method => {
		if (method === "browser.open_split") return { surface_id: `surface-${++openCount}`, url: "about:blank" };
		if (method === "surface.close" && close) return close();
		return {};
	});
	return { connect, disconnect };
}

function makeKind(socketSuffix: string): CmuxKind {
	return { kind: "cmux", socketPath: `/tmp/omp-test-${socketSuffix}.sock`, surface: `surface-${socketSuffix}` };
}

async function drainAllTabs(): Promise<void> {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releasing tabs mutates the map
	for (const name of [...getTabsMapForTest().keys()]) {
		await releaseTab(name, { kill: false }).catch(() => undefined);
	}
}

afterEach(async () => {
	await drainAllTabs();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it.each([true, false])("rejects aborted open without leaving a browser (already aborted: %p)", async already => {
	const gate = Promise.withResolvers<void>();
	const { connect, disconnect } = mockCmuxClient();
	connect.mockImplementation(() => gate.promise);
	const controller = new AbortController();
	if (already) controller.abort();
	const pending = acquireBrowser(makeKind("abort"), { cwd: "/tmp", signal: controller.signal });
	controller.abort();
	gate.resolve();
	await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
	expect(connect).toHaveBeenCalledTimes(already ? 0 : 1);
	expect(disconnect).toHaveBeenCalledTimes(already ? 0 : 1);
	expect(getBrowsersMapForTest().size).toBe(0);
});

describe("browser lifecycle — session-scoped teardown reaps owned tabs", () => {
	it("acquireTab records ownerSessionId and releaseTabsForOwner tears down only that session's tabs", async () => {
		mockCmuxClient();

		const kindA = makeKind("owner-a");
		const kindB = makeKind("owner-b");
		const browserA = await acquireBrowser(kindA, { cwd: "/tmp" });
		const browserB = await acquireBrowser(kindB, { cwd: "/tmp" });

		const tabA = await acquireTab("tab-a", browserA, { timeoutMs: 1_000, ownerSessionId: "session-A" });
		const tabB = await acquireTab("tab-b", browserB, { timeoutMs: 1_000, ownerSessionId: "session-B" });

		expect(tabA.tab.ownerSessionId).toBe("session-A");
		expect(tabB.tab.ownerSessionId).toBe("session-B");
		expect(getTabsMapForTest().size).toBe(2);

		// Dispose only session A. Session B's tab (and its browser) must survive
		// because a shared long-lived process may still be running under B.
		const released = await releaseTabsForOwner("session-A", { kill: false });
		expect(released).toBe(1);
		expect(getTabsMapForTest().has("tab-a")).toBe(false);
		expect(getTabsMapForTest().has("tab-b")).toBe(true);

		await releaseTabsForOwner("session-B", { kill: false });
		expect(getTabsMapForTest().size).toBe(0);
		expect(getBrowsersMapForTest().size).toBe(0);
	});

	it("acquireTab reusing an existing tab preserves the original owner", async () => {
		mockCmuxClient();

		const kind = makeKind("reuse");
		const browser = await acquireBrowser(kind, { cwd: "/tmp" });

		const first = await acquireTab("reuse-tab", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
		const second = await acquireTab("reuse-tab", browser, { timeoutMs: 1_000, ownerSessionId: "session-B" });

		expect(first.tab).toBe(second.tab);
		expect(second.created).toBe(false);
		// Reuse must NOT reassign ownership — a subagent re-driving an existing
		// tab shouldn't yank teardown responsibility from the session that opened it.
		expect(second.tab.ownerSessionId).toBe("session-A");

		// releaseTabsForOwner("session-B") is a no-op here — the tab belongs to A.
		const releasedB = await releaseTabsForOwner("session-B", { kill: false });
		expect(releasedB).toBe(0);
		expect(getTabsMapForTest().has("reuse-tab")).toBe(true);

		const releasedA = await releaseTabsForOwner("session-A", { kill: false });
		expect(releasedA).toBe(1);
		expect(getTabsMapForTest().has("reuse-tab")).toBe(false);
	});

	it.each(["agent-subagent", undefined])(
		"releases owned tabs for browser.close(all), owner %p (#15975)",
		async owner => {
			mockCmuxClient();
			const browser = await acquireBrowser(makeKind("close-all"), { cwd: "/tmp" });
			await acquireTab("parent-tab", browser, { timeoutMs: 1_000, ownerSessionId: "agent-parent", persist: true });
			await acquireTab("subagent-tab", browser, { timeoutMs: 1_000, ownerSessionId: "agent-subagent" });
			const session = toolSession("/tmp", {
				hasUI: true,
				getEvalKernelOwnerId: owner ? () => owner : undefined,
				settings: Settings.isolated({ "browser.enabled": true }),
			});
			const { invoke } = browserHarness(session);
			const result = await invoke({ action: "close", all: true });
			expect(resultText(result)).toBe(owner ? "Released 1 managed tab" : "Released 2 managed tabs");
			expect([...getTabsMapForTest().keys()]).toEqual(owner ? ["parent-tab"] : []);
		},
	);
});

describe("browser lifecycle — close deadlines", () => {
	it("rejects a stuck close with the backend, tab, and pending resource", async () => {
		vi.useFakeTimers();
		const stuck = Promise.withResolvers<Record<string, unknown>>();
		mockCmuxClient(() => stuck.promise);

		const kind: CmuxKind = { kind: "cmux", socketPath: "/tmp/omp-close-deadline.sock" };
		const browser = await acquireBrowser(kind, { cwd: "/tmp" });
		await acquireTab("probe", browser, { timeoutMs: 1_000 });

		const close = releaseTab("probe", { timeoutMs: 100 });
		vi.advanceTimersByTime(100);

		await expect(close).rejects.toThrow(
			'Timed out after 100ms closing cmux browser tab "probe"; pending resource: cmux surface "surface-1" (surface.close)',
		);
		expect(getTabsMapForTest().has("probe")).toBe(false);
		expect(getBrowsersMapForTest().size).toBe(0);
	});
});
