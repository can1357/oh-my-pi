import { afterEach, beforeEach, expect, it } from "bun:test";
import { attachmentEnded } from "../extension/worker/attachments";
import { runRelayRpc } from "../extension/worker/relay-rpc";
import { forgetYielded, installTabYielding } from "../extension/worker/yielded-tabs";
import { preserveChrome } from "./helpers/Ubrowserrel1";

type Listener = (message: unknown, sender: unknown, reply: (answer: unknown) => void) => boolean | undefined;

let restoreChrome: () => void;
let attached: Set<number>;
let listener: Listener;
/** Holds Chrome's attach until it resolves. */
let attachGate: Promise<void>;

beforeEach(() => {
	restoreChrome = preserveChrome();
	attached = new Set();
	attachGate = Promise.resolve();
	Reflect.set(globalThis, "chrome", {
		runtime: { onMessageExternal: { addListener: (added: Listener) => (listener = added) } },
		tabs: {
			get: async (tabId: number) => {
				if (tabId === 404) throw new Error("No tab with id: 404.");
				return { id: tabId };
			},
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
		},
	});
	installTabYielding();
});

afterEach(() => {
	for (const tabId of [1, 2, 3]) forgetYielded(tabId);
	restoreChrome();
});

const ask = (tabId: number): Promise<unknown> =>
	new Promise(resolve => expect(listener({ omp: "yieldTab", tabId }, {}, resolve)).toBe(true));
const link = { open: true };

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
	await Bun.sleep(5);
	expect(answered).toBe(false);
	gate.resolve();
	await attaching;
	expect(await answer).toEqual({ ok: true });
	expect(attached.has(2)).toBe(false);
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
