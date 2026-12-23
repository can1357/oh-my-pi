import { afterEach, beforeEach, expect, it } from "bun:test";
import { groupRelayTabs } from "../extension/worker/groups";
import { removeTab } from "../extension/worker/tabs";
import { preserveChrome } from "./helpers/Ubrowserrel1";

const NONE = -1;

let restoreChrome: () => void;
let tabs: Map<number, number>;
let saved: Map<number, string>;
let popups: Set<number>;

// Chrome model with one normal window (1) and a popup window per tab in `popups`: closing the last tab leaves a group
// saved; ungrouping it deletes the group.
beforeEach(() => {
	restoreChrome = preserveChrome();
	tabs = new Map();
	saved = new Map();
	popups = new Set();
	let nextGroup = 100;
	const open = (id: number) => [...tabs.values()].includes(id);
	const windowOf = (id: number) => (popups.has(id) ? 1000 + id : 1);
	const tab = (id: number, groupId: number) => ({ id, groupId, windowId: windowOf(id) });
	const move = (ids: number | number[], groupId: number) => {
		for (const id of [ids].flat()) {
			const previous = tabs.get(id)!;
			tabs.set(id, groupId);
			if (previous !== NONE && !open(previous)) saved.delete(previous);
		}
	};
	Reflect.set(globalThis, "chrome", {
		storage: { session: { get: async (defaults: object) => defaults, set: async () => {} } },
		tabs: {
			get: async (id: number) => (tabs.has(id) ? tab(id, tabs.get(id)!) : undefined),
			group: async ({ tabIds, groupId }: chrome.tabs.GroupOptions) => {
				const id = groupId ?? nextGroup++;
				if (!saved.has(id)) saved.set(id, "");
				move(tabIds, id);
				return id;
			},
			query: async ({ groupId }: { groupId: number }) =>
				[...tabs].filter(([, id]) => id === groupId).map(([id]) => tab(id, groupId)),
			ungroup: async (ids: number | number[]) => move(ids, NONE),
			remove: async (id: number) => tabs.delete(id),
		},
		windows: { get: async (id: number) => ({ id, type: id === 1 ? "normal" : "popup" }) },
		tabGroups: {
			TAB_GROUP_ID_NONE: NONE,
			get: async (id: number) => ({ id, title: saved.get(id) }),
			query: async ({ title, windowId }: { title: string; windowId?: number }) =>
				[...saved]
					.filter(([, name]) => name === title)
					.filter(([id]) =>
						[...tabs].some(([tabId, group]) => group === id && (windowId ?? windowOf(tabId)) === windowOf(tabId)),
					)
					.map(([id]) => ({ id, title })),
			update: async (id: number, props: { title: string }) => saved.set(id, props.title),
		},
	});
});
afterEach(() => restoreChrome());

it("keeps a relay group until its last tab closes and leaves no saved group between sessions", async () => {
	for (const first of [1, 3]) {
		const last = first + 1;
		tabs.set(first, NONE);
		tabs.set(last, NONE);
		const { grouped } = await groupRelayTabs([first, last], "omp", "cyan");
		await removeTab(first);
		expect([...saved.values()]).toEqual(["omp"]);
		expect(tabs.get(last)).toBe(grouped[String(last)]);
		await removeTab(last);
		expect(saved.size).toBe(0);
		expect(tabs.size).toBe(0);
	}
});

it("closes a tab in the user's own group without deleting the saved group", async () => {
	await groupRelayTabs([], "omp", "cyan");
	saved.set(20, "research");
	tabs.set(5, 20);
	await removeTab(5);
	expect([...saved.values()]).toEqual(["research"]);
	expect(tabs.has(5)).toBe(false);
});

it("leaves no saved group when a popup closes itself, and still groups the other tabs", async () => {
	tabs.set(1, NONE);
	tabs.set(2, NONE);
	popups.add(2);
	const { grouped } = await groupRelayTabs([2, 1], "omp", "cyan");
	// The page closes its own popup, so removeTab never runs for it.
	tabs.delete(2);
	expect(grouped).toEqual({ "1": tabs.get(1)! });
	expect([...saved.values()]).toEqual(["omp"]);
	await removeTab(1);
	expect(saved.size).toBe(0);
});
