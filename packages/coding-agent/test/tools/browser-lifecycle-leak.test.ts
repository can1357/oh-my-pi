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
import * as harness from "../helpers/t-agent-session-7";
import type { CmuxKind } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/rpc";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { acquireBrowser, getBrowsersMapForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	demotePersistTabsForOwner,
	getTabsMapForTest,
	isIdleCloseCandidate,
	releaseTab,
	releaseTabsForOwner,
	type TabSession,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { rejectionOf } from "../helpers/rejection";
import { browserHarness, browserSession, resultText, toolSession } from "../helpers/Ucodingagen5";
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
	await harness.disposeTestSessions();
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

		const first = await acquireTab("reuse-tab", browser, {
			timeoutMs: 1_000,
			ownerSessionId: "session-A",
			ownerAgentKey: "key-A",
		});
		// A subagent of the agent that opened the tab takes it over by name.
		const second = await acquireTab("reuse-tab", browser, {
			timeoutMs: 1_000,
			ownerSessionId: "session-B",
			ownerAgentKey: "key-B",
			ancestorAgentKeys: ["key-A"],
		});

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

	// Each open is queued behind the first for the same name, past any check made before the name was taken.
	it.each([
		// A differing dialog policy would close the tab and reopen it for the caller.
		["a sibling's open with another dialog policy", "key-Main", "sibling", { dialogs: "accept" }, "another agent"],
		["a subagent's open with another dialog policy", "key-Lister", "sibling", { dialogs: "accept" }, "descends"],
		["a subagent's open on another browser", "key-Lister", "other-browser", {}, "descends"],
		// Worker-init options, which the open recycles a tab for before it is queued.
		["a subagent's open with a user agent", "key-Lister", "sibling", { userAgent: "probe" }, "descends"],
	] as const)("refuses %s and leaves the tab to its owner", async (_, parentKey, kindName, options, expected) => {
		mockCmuxClient();
		const browser = await acquireBrowser(makeKind("sibling"), { cwd: "/tmp" });
		const first = await acquireTab("ssa", browser, {
			timeoutMs: 1_000,
			ownerSessionId: "kernel-A",
			ownerAgentId: "Lister",
			ownerAgentKey: "key-Lister",
			ancestorAgentKeys: ["key-Main"],
		});
		const error = await rejectionOf(
			acquireTab("ssa", await acquireBrowser(makeKind(kindName), { cwd: "/tmp" }), {
				timeoutMs: 1_000,
				...options,
				ownerSessionId: "kernel-B",
				ownerAgentId: "Packer",
				ownerAgentKey: "key-Packer",
				ancestorAgentKeys: [parentKey],
			}),
		);
		expect(error).toBeInstanceOf(ToolError);
		expect(error).toMatchObject({ message: expect.stringContaining(expected) });
		expect(getTabsMapForTest().get("ssa")).toBe(first.tab);
		expect(first.tab.state).toBe("alive");
	});

	it.each([
		["a sibling", "Packer", "open in another agent (Lister); open your own tab under another name"],
		// Without transcripts: its live spawner's key.
		["its subagent", "Checker", "reopen it with the app and options it was opened with to reuse it"],
		// No live spawner key (restored, or its parent parked or revived), but its transcript is in the opener's tree.
		["a restored subagent", "Restored", "reopen it with the app and options it was opened with to reuse it"],
		// Holds a registry id whose agent ended; the agent now under that id did not spawn it.
		[
			"an agent of a reused parent id",
			"Orphan",
			"open in another agent (Lister); open your own tab under another name",
		],
	])("tells %s opening the tab on another browser not to close it", async (_, caller, expected) => {
		mockCmuxClient();
		const registry = new AgentRegistry();
		const keys = new Map<string, string>();
		const register = (id: string, parentId: string, parentSessionKey: string | undefined) => {
			const { session } = harness.createTestSession(id === "Lister" ? { sessionManager: "persisted" } : {});
			keys.set(id, session.instanceKey);
			registry.register({ id, displayName: id, kind: "sub", parentId, parentSessionKey, session });
			return session;
		};
		const listerFile = register("Lister", "Main", "key-Main").sessionFile!;
		register("Packer", "Main", "key-Main");
		register("Checker", "Lister", keys.get("Lister"));
		register("Restored", "Lister", undefined);
		register("Orphan", "Lister", "key-earlier-Lister");
		const transcripts: Record<string, string> = {
			Packer: "/tmp/omp-tabs/Main/Packer.jsonl",
			Restored: `${listerFile.slice(0, -".jsonl".length)}/Restored.jsonl`,
			Orphan: "/tmp/omp-tabs/Main/Earlier/Orphan.jsonl",
		};
		const browser = await acquireBrowser(makeKind("other-kind"), { cwd: "/tmp" });
		const first = await acquireTab("ssa", browser, {
			timeoutMs: 1_000,
			ownerSessionId: "kernel-Lister",
			ownerAgentId: "Lister",
			ownerAgentKey: keys.get("Lister"),
		});
		const { invoke } = browserHarness(
			browserSession(
				{},
				{
					getEvalKernelOwnerId: () => `kernel-${caller}`,
					getSessionFile: () => transcripts[caller] ?? null,
					getAgentId: () => caller,
					getAgentSession: () => registry.get(caller)?.session ?? undefined,
					agentRegistry: registry,
				},
			),
		);
		const error = await rejectionOf(invoke({ action: "open", name: "ssa" }));
		expect(error).toMatchObject({ message: expect.stringContaining(expected) });
		expect(getTabsMapForTest().get("ssa")).toBe(first.tab);
	});

	it("lets another agent open a name whose tab is being closed", async () => {
		const closing = Promise.withResolvers<Record<string, unknown>>();
		mockCmuxClient(() => closing.promise);
		const browser = await acquireBrowser(makeKind("closing"), { cwd: "/tmp" });
		await acquireTab("ssa", browser, { timeoutMs: 1_000, ownerSessionId: "kernel-A", ownerAgentId: "Lister" });
		const close = releaseTab("ssa", { kill: false });
		const open = acquireTab("ssa", browser, { timeoutMs: 1_000, ownerSessionId: "kernel-B", ownerAgentId: "Packer" });
		closing.resolve({});
		await close;
		expect((await open).tab.ownerSessionId).toBe("kernel-B");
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

describe("browser lifecycle — persist is scoped to its conversation", () => {
	function stubTab(name: string, overrides: Record<string, unknown> = {}): TabSession {
		return {
			name,
			backend: "webkit",
			kindTag: "webkit",
			state: "alive",
			pending: new Map(),
			ownerSessionId: "session-A",
			persist: true,
			lastActivityAt: 0,
			...overrides,
		} as unknown as TabSession;
	}

	// Contract: leaving a conversation hands its persist tabs to idle close; continuing it keeps them.
	it("keeps persist tabs across a fork and releases them on /clear and /new", async () => {
		const owner = "persist-scope-owner";
		const { session, sessionManager } = harness.createTestSession({
			sessionManager: "persisted",
			config: { evalKernelOwnerId: owner },
		});
		sessionManager.appendMessage({ role: "user", content: "open the admin page", timestamp: 1 });
		await sessionManager.ensureOnDisk();
		const tab = stubTab("persist-scope", { ownerSessionId: owner });
		getTabsMapForTest().set(tab.name, tab);
		try {
			expect(await session.fork()).toBe(true);
			expect(tab.persist).toBe(true);
			await session.resetSessionContext();
			expect(tab.persist).toBe(false);
			tab.persist = true;
			expect(await session.newSession()).toBe(true);
			expect(tab.persist).toBe(false);
		} finally {
			getTabsMapForTest().delete(tab.name);
			await harness.disposeTestSessions();
		}
	});

	it("demotes omp-launched persist tabs on a conversation boundary, keeping relay pages", () => {
		const tabs = getTabsMapForTest();
		const owned = stubTab("persist-owned");
		const cloud = stubTab("persist-cloud", { backend: "worker", kindTag: "cloud" });
		const relay = stubTab("persist-relay", { kindTag: "relay" });
		const adopted = stubTab("persist-tern", {
			backend: "tern",
			kindTag: "tern",
			ternTab: { adopted: { block: 3 } },
		});
		const otherOwner = stubTab("persist-other", { ownerSessionId: "session-B" });
		const plain = stubTab("persist-plain", { persist: false });
		const all = [owned, cloud, relay, adopted, otherOwner, plain];
		for (const tab of all) tabs.set(tab.name, tab);
		try {
			expect(demotePersistTabsForOwner("session-A")).toBe(2);
			expect(owned.persist).toBe(false);
			expect(cloud.persist).toBe(false);
			expect(relay.persist).toBe(true);
			expect(adopted.persist).toBe(true);
			expect(otherOwner.persist).toBe(true);
			expect(plain.persist).toBe(false);
			expect(demotePersistTabsForOwner("")).toBe(0);
			// A demoted tab returns to the idle-close sweep instead of staying exempt.
			expect(isIdleCloseCandidate(owned, "session-A", 60_000, 30_000)).toBe(true);
			// A cloud vendor bills its session until the last tab closes, so it must reach idle close too.
			expect(isIdleCloseCandidate(cloud, "session-A", 60_000, 30_000)).toBe(true);
			expect(isIdleCloseCandidate(relay, "session-A", 60_000, 30_000)).toBe(false);
		} finally {
			for (const tab of all) tabs.delete(tab.name);
		}
	});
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
