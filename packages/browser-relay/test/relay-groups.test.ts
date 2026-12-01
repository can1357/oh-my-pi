import { afterEach, beforeEach, expect, it } from "bun:test";
import { groupRelayTabs } from "../extension/worker/groups";
import { removeTab } from "../extension/worker/tabs";
import { preserveChrome } from "./helpers/Ubrowserrel1";

const NONE = -1;

let restoreChrome: () => void;
let tabs: Map<number, number>;
let saved: Map<number, string>;

// Single-window Chrome model: closing the last tab leaves a group saved; ungrouping it deletes the group.
beforeEach(() => {
	restoreChrome = preserveChrome();
	tabs = new Map();
	saved = new Map();
	let nextGroup = 100;
	const open = (id: number) => [...tabs.values()].includes(id);
	const tab = (id: number, groupId: number) => ({ id, groupId, windowId: 1 });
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
		tabGroups: {
			TAB_GROUP_ID_NONE: NONE,
			get: async (id: number) => ({ id, title: saved.get(id) }),
			query: async ({ title }: { title: string }) =>
				[...saved].filter(([id, name]) => open(id) && name === title).map(([id]) => ({ id, title })),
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
