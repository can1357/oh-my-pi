import { afterEach, beforeEach, expect, it } from "bun:test";
import { attachmentEnded } from "../extension/worker/attachments";
import { relayOverlay, restoreAfterNavigation } from "../extension/worker/overlay-host";
import { connectChatRelay } from "../extension/worker/relay";
import { runRelayRpc } from "../extension/worker/relay-rpc";
import type * as YieldedTabs from "../extension/worker/yielded-tabs";
import { forgetYielded, installTabYielding } from "../extension/worker/yielded-tabs";
import { preserveChrome } from "./helpers/Ubrowserrel1";

type Listener = (message: unknown, sender: unknown, reply: (answer: unknown) => void) => boolean | undefined;

const REFUSAL = "Cannot access a chrome-extension:// URL of different extension";
const link = { open: true };

let restoreChrome: () => void;
let attached: Set<number>;
let listener: Listener;
let session: Record<string, unknown>;
/** Holds Chrome's attach until it resolves. */
let attachGate: Promise<void>;
/** Holds the debugger probes of a hello until it resolves. */
let targetsGate: Promise<void>;
/** Holds a frame sweep until it resolves. */
let sweepGate: Promise<void>;
let sweeps: number;
let commands: number;
/** Overlay commands that reached a page, as `tab:op`. */
let overlayOps: string[];

beforeEach(() => {
	restoreChrome = preserveChrome();
	attached = new Set();
	session = {};
	attachGate = targetsGate = sweepGate = Promise.resolve();
	sweeps = commands = 0;
	overlayOps = [];
	Reflect.set(globalThis, "chrome", {
		runtime: { id: "omp", onMessageExternal: { addListener: (added: Listener) => (listener = added) } },
		tabs: {
			get: async (tabId: number) => {
				if (tabId === 404) throw new Error("No tab with id: 404.");
				return { id: tabId };
			},
			query: async () => [1, 2].map(id => ({ id, url: "https://example.com/", windowId: 1, groupId: -1 })),
			sendMessage: async (tabId: number, command: { op: string }) => {
				overlayOps.push(`${tabId}:${command.op}`);
				return true;
			},
		},
		scripting: {
			executeScript: async () => {
				sweeps++;
				await sweepGate;
				return [{ frameId: 0, result: { found: 1, emptied: [] } }];
			},
		},
		storage: {
			session: {
				get: async (query: string | Record<string, unknown>) => ({
					...(typeof query === "string" ? {} : query),
					...structuredClone(session),
				}),
				set: async (values: Record<string, unknown>) => void Object.assign(session, structuredClone(values)),
			},
			local: { get: async () => ({ relayInstanceId: "instance" }) },
		},
		debugger: {
			attach: async ({ tabId }: { tabId: number }) => {
				await attachGate;
				attached.add(tabId);
			},
			detach: async ({ tabId }: { tabId: number }) => {
				if (!attached.delete(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
				attachmentEnded(tabId);
			},
			getTargets: async () => {
				const targets = [...attached].map(tabId => ({ tabId, attached: true }));
				await targetsGate;
				return targets;
			},
			sendCommand: async (_target: unknown, method: string) => {
				if (method === "Target.getTargetInfo") return {};
				commands++;
				throw new Error(REFUSAL);
			},
		},
	});
	installTabYielding();
});

afterEach(() => {
	for (const tabId of [1, 2, 3]) forgetYielded(tabId);
	restoreChrome();
});

function ask(tabId: number): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	expect(listener({ omp: "yieldTab", tabId }, {}, resolve)).toBe(true);
	return promise;
}

/** Run every promise callback that is ready; the stubs above use no timers. */
async function drain(): Promise<void> {
	for (let turn = 0; turn < 50; turn++) await Promise.resolve();
}

/** The module as a restarted worker has it: without its memory. Only a dynamic import with a new query loads it again. */
async function restartedModule(): Promise<typeof YieldedTabs> {
	return await import(`../extension/worker/yielded-tabs.ts?restart=${crypto.randomUUID()}`);
}

/** Open a chat link; resolves with its hello. */
function hello(): Promise<{ tabs: { tabId: number }[]; attachedTabIds: number[] }> {
	const { promise, resolve } = Promise.withResolvers<{ tabs: { tabId: number }[]; attachedTabIds: number[] }>();
	const relay = connectChatRelay({
		postMessage: ({ line }: { line: string }) => {
			resolve(JSON.parse(line));
			queueMicrotask(() => relay.close());
		},
		disconnect: () => {},
	} as unknown as chrome.runtime.Port);
	return promise;
}

it("detaches a yielded tab and refuses it until it closes", async () => {
	await runRelayRpc({ op: "attach", tabId: 1 }, link);
	expect(await ask(1)).toEqual({ ok: true });
	expect(attached.has(1)).toBe(false);
	await expect(runRelayRpc({ op: "attach", tabId: 1 }, link)).rejects.toThrow("stay out");
	expect(attached.has(1)).toBe(false);

	forgetYielded(1);
	await runRelayRpc({ op: "attach", tabId: 1 }, link);
	expect(attached.has(1)).toBe(true);
	await runRelayRpc({ op: "detach", tabId: 1 }, link);
});

it("answers only after an attach that was already running is undone", async () => {
	const gate = Promise.withResolvers<void>();
	attachGate = gate.promise;
	const attaching = runRelayRpc({ op: "attach", tabId: 2 }, link);
	let answered = false;
	const answer = ask(2).then(result => {
		answered = true;
		return result;
	});
	await drain();
	expect(answered).toBe(false);
	gate.resolve();
	await attaching;
	expect(await answer).toEqual({ ok: true });
	expect(attached.has(2)).toBe(false);
});

it("keeps a yielded tab out after the worker restarts", async () => {
	expect(await ask(1)).toEqual({ ok: true });
	const restarted = await restartedModule();
	expect(restarted.isYielded(1)).toBe(false);
	await restarted.yieldedTabsLoaded();
	expect(restarted.isYielded(1)).toBe(true);
	expect(restarted.isYielded(2)).toBe(false);
});

it("forgets a yielded tab whose close woke the worker", async () => {
	expect(await ask(1)).toEqual({ ok: true });
	const restarted = await restartedModule();
	restarted.forgetYielded(1);
	await restarted.yieldedTabsLoaded();
	await drain();
	expect(restarted.isYielded(1)).toBe(false);
	expect(session["omp.yieldedTabs"]).toEqual([]);
});

it("reports a failure when the request cannot be recorded", async () => {
	chrome.storage.session.set = async () => {
		throw new Error("quota");
	};
	expect(await ask(1)).toEqual({ ok: false, error: "quota" });
});

it("leaves out of a pending hello a tab that yields meanwhile", async () => {
	attached.add(1);
	const gate = Promise.withResolvers<void>();
	targetsGate = gate.promise;
	const pending = hello();
	await drain();
	expect(await ask(1)).toEqual({ ok: true });
	gate.resolve();
	const { tabs, attachedTabIds } = await pending;
	expect(tabs.map(tab => tab.tabId)).toEqual([2]);
	expect(attachedTabIds).toEqual([]);
});

it("waits for a running frame sweep, and neither sweeps nor retries after it", async () => {
	const gate = Promise.withResolvers<void>();
	sweepGate = gate.promise;
	const sending = runRelayRpc({ op: "send", tabId: 1, method: "Page.enable", clearForeignFrames: true }, link).catch(
		String,
	);
	await drain();
	expect([commands, sweeps]).toEqual([1, 1]);
	let answered = false;
	const answer = ask(1).then(result => {
		answered = true;
		return result;
	});
	await drain();
	expect(answered).toBe(false);
	gate.resolve();
	expect(await answer).toEqual({ ok: true });
	expect(await sending).toContain(REFUSAL);
	expect([commands, sweeps]).toEqual([1, 1]);
});

it("removes the overlay and does not restore it on the next page", async () => {
	await relayOverlay(1, "mount");
	overlayOps = [];
	expect(await ask(1)).toEqual({ ok: true });
	expect(overlayOps).toContain("1:unmount");
	overlayOps = [];
	await restoreAfterNavigation(1, -1);
	await expect(relayOverlay(1, "mount")).rejects.toThrow("stay out");
	expect(overlayOps).toEqual([]);
});

it("yields a tab omp never attached to, and reports a tab that does not exist", async () => {
	expect(await ask(3)).toEqual({ ok: true });
	expect(await ask(404)).toEqual({ ok: false, error: "No tab with id: 404." });
});

it("ignores other messages", () => {
	for (const message of [null, "yieldTab", {}, { omp: "yieldTab" }, { omp: "yieldTab", tabId: "1" }]) {
		expect(listener(message, {}, () => {})).toBeUndefined();
	}
});
