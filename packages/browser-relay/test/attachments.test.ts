import { afterEach, beforeEach, expect, it } from "bun:test";
import { adoptOrphans, attachmentEnded, releaseLink } from "../extension/worker/attachments";
import { runRelayRpc } from "../extension/worker/relay-rpc";
import { preserveChrome } from "./helpers/Ubrowserrel1";

let restoreChrome: () => void;
/** Tabs Chrome holds this extension's attachment on. */
let attached: Set<number>;
let attaches: number;
/** Root-session commands that reached Chrome. */
let sent: { tabId: number; method: string; params: unknown }[];

// Chrome's model: one attachment per extension and tab; a second attach is refused, and a detach fires onDetach
// (the worker's listener calls `attachmentEnded`) before it resolves.
beforeEach(() => {
	restoreChrome = preserveChrome();
	attached = new Set();
	attaches = 0;
	sent = [];
	Reflect.set(globalThis, "chrome", {
		debugger: {
			attach: async ({ tabId }: { tabId: number }) => {
				// Yield, so attaches the worker failed to order would interleave.
				await Promise.resolve();
				if (attached.has(tabId))
					throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
				attached.add(tabId);
				attaches++;
			},
			detach: async ({ tabId }: { tabId: number }) => {
				if (!attached.delete(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
				attachmentEnded(tabId);
			},
			sendCommand: async ({ tabId }: { tabId: number }, method: string, params: unknown) => {
				sent.push({ tabId, method, params });
				return {};
			},
		},
	});
});

afterEach(() => restoreChrome());

it("shares one attachment between links that attach a tab at once, and detaches after the last leaves", async () => {
	const a = { open: true };
	const b = { open: true };
	await Promise.all([runRelayRpc({ op: "attach", tabId: 1 }, a), runRelayRpc({ op: "attach", tabId: 1 }, b)]);
	expect(attaches).toBe(1);

	await runRelayRpc({ op: "detach", tabId: 1 }, a);
	expect(attached.has(1)).toBe(true);
	await runRelayRpc({ op: "detach", tabId: 1 }, b);
	expect(attached.has(1)).toBe(false);
});

it("adopts an attachment no live link holds on attach, and detaches it for that link", async () => {
	// The worker restarted, or every link holding the tab ended: Chrome still debugs it for this extension.
	attached.add(2);
	const a = { open: true };
	await runRelayRpc({ op: "attach", tabId: 2 }, a);
	await runRelayRpc({ op: "detach", tabId: 2 }, a);
	expect(attached.has(2)).toBe(false);
});

it("hands an unheld attachment to one hello, and a link that ends leaves it to the next", async () => {
	attached.add(3);
	const a = { open: true };
	const b = { open: true };
	expect(adoptOrphans([3], a)).toEqual([3]);
	expect(adoptOrphans([3], b)).toEqual([]);

	a.open = false;
	releaseLink(a);
	expect(attached.has(3)).toBe(true);
	expect(adoptOrphans([3], b)).toEqual([3]);
	await runRelayRpc({ op: "detach", tabId: 3 }, b);
	expect(attached.has(3)).toBe(false);
});

it("keeps a tab-wide switch on while another holder wants it", async () => {
	const a = { open: true };
	const b = { open: true };
	await runRelayRpc({ op: "attach", tabId: 4 }, a);
	await runRelayRpc({ op: "attach", tabId: 4 }, b);
	const focus = (enabled: boolean) =>
		({ op: "send", tabId: 4, method: "Emulation.setFocusEmulationEnabled", params: { enabled } }) as const;

	await runRelayRpc(focus(true), a);
	await runRelayRpc(focus(true), b);
	await runRelayRpc(focus(false), a);
	expect(sent.map(command => command.params)).toEqual([{ enabled: true }, { enabled: true }]);
	await runRelayRpc(focus(false), b);
	expect(sent.at(-1)?.params).toEqual({ enabled: false });
});

it("turns off root auto-attach a link left on when it ends, for the holders left", async () => {
	const a = { open: true };
	const b = { open: true };
	await runRelayRpc({ op: "attach", tabId: 5 }, a);
	await runRelayRpc({ op: "attach", tabId: 5 }, b);
	await runRelayRpc(
		{ op: "send", tabId: 5, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } },
		a,
	);

	a.open = false;
	releaseLink(a);
	expect(sent.at(-1)).toEqual({
		tabId: 5,
		method: "Target.setAutoAttach",
		params: { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
	});
	expect(attached.has(5)).toBe(true);
});
