import { type Accessor, computed } from "@oh-my-pi/pi-tui";

/**
 * Splits a keyed item list into a key → item lookup and a key list that only
 * changes when the keys do, so a `<For>` over the keys keeps its rows while the
 * items update; shared by the status bar, footer and composer facts.
 */
export function keyedItems<T extends { readonly key: string }>(
	items: Accessor<readonly T[]>,
): { readonly byKey: Accessor<Map<string, T>>; readonly keys: Accessor<string[]> } {
	return {
		byKey: computed(() => new Map(items().map(item => [item.key, item]))),
		keys: computed(() => items().map(item => item.key), {
			equals: (a, b) => a.length === b.length && a.every((key, i) => key === b[i]),
		}),
	};
}
