/**
 * The search selector's native picker contract: an item keeps its id across
 * queries (a query reorders the catalogue through `order` and marks `hits`),
 * and a windowed list pages by `range` past the loaded entries instead of a
 * "Load more…" row.
 */
import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import type {
	ExtensionUISearchPage,
	ExtensionUISearchSource,
} from "../../../../src/extensibility/extensions/search-select";
import { SearchSelector } from "../../../../src/ui/overlays/pickers/search-selector";
import { findKind, mountOverlay } from "../../../helpers/overlay-terminal";

interface PickerProps {
	items: readonly TspPickerItem[];
	order?: readonly string[];
	hits?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
	window?: { at: number; size: number };
}

const flush = () => Bun.sleep(0);

function harness() {
	const calls: {
		query: string;
		cursor: string | undefined;
		resolve(page: ExtensionUISearchPage<number>): void;
	}[] = [];
	const source: ExtensionUISearchSource<number> = {
		noun: "changes",
		debounceMs: 0,
		search: (query, cursor) => {
			const { promise, resolve } = Promise.withResolvers<ExtensionUISearchPage<number>>();
			calls.push({ query, cursor, resolve });
			return promise;
		},
	};
	const picked: number[] = [];
	const term = mountOverlay(() =>
		SearchSelector({
			title: "Open changes",
			source,
			onSelect: value => picked.push(value),
			onCancel: () => {},
			windowed: () => true,
		}),
	);
	const picker = (): UiNode => findKind(term.surface.layer()[0]!, "picker")!;
	const props = () => picker().props() as unknown as PickerProps;
	const labels = () => {
		const { items, order } = props();
		const byId = new Map(items.map(item => [item.id, item.label]));
		return (order ?? items.map(item => item.id)).map(id => byId.get(id));
	};
	const type = (text: string) => {
		for (const ch of text) term.press(ch);
	};
	return { calls, picked, term, picker, props, labels, type };
}

test("an item keeps its id across queries and the catalogue holds still while typing", async () => {
	const h = harness();
	h.calls[0]!.resolve({
		items: [
			{ label: "Alpha fix", value: 1 },
			{ label: "Beta docs", value: 2 },
		],
	});
	await flush();
	const alphaId = h.props().order![0]!;
	const catalogue = h.props().items;

	// The stand-in filter only reorders: same items, Alpha's id, its hit marked.
	h.type("alp");
	expect(h.props().items).toBe(catalogue);
	expect(h.props().order).toEqual([alphaId]);
	expect(h.props().hits?.[alphaId]).toEqual([[0, 3]]);

	// The source's own answer repeats Alpha and brings Gamma: Alpha keeps its id, Gamma joins the catalogue.
	h.calls.at(-1)!.resolve({
		items: [
			{ label: "Gamma", value: 3 },
			{ label: "Alpha fix", value: 1 },
		],
	});
	await flush();
	expect(h.labels()).toEqual(["Gamma", "Alpha fix"]);
	expect(h.props().order![1]).toBe(alphaId);
	expect(h.props().items.map(item => item.label)).toEqual(["Alpha fix", "Beta docs", "Gamma"]);
});

test("a windowed list runs one placeholder past the last page and loads the next when it is asked for", async () => {
	const h = harness();
	h.calls[0]!.resolve({ items: [{ label: "One", value: 1 }], next: "2" });
	await flush();
	expect(h.labels()).toEqual(["One"]);
	expect(h.props().window).toEqual({ at: 0, size: 2 });

	// A range inside the loaded entries fetches nothing; one reaching the placeholder fetches page 2 once.
	h.picker().handlers.onRange!(0, 1, { type: "range", key: "", from: 0, to: 1 });
	expect(h.calls).toHaveLength(1);
	h.picker().handlers.onRange!(0, 2, { type: "range", key: "", from: 0, to: 2 });
	h.picker().handlers.onRange!(0, 2, { type: "range", key: "", from: 0, to: 2 });
	expect(h.calls.map(call => call.cursor)).toEqual([undefined, "2"]);

	h.calls[1]!.resolve({ items: [{ label: "Two", value: 2 }] });
	await flush();
	expect(h.labels()).toEqual(["One", "Two"]);
	expect(h.props().window).toEqual({ at: 0, size: 2 });

	h.term.press("down");
	h.term.press("enter");
	expect(h.picked).toEqual([2]);
});
