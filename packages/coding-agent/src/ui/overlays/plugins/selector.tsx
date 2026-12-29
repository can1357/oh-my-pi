/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The marketplace plugin selector: every plugin the configured marketplaces offer (version, install state and
 * scope as badges); picking one installs it. Typing filters the list by name, marketplace and description. The
 * terminal draws the `plugins` look.
 */
import { computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { fuzzyFilter } from "../../../utils/fuzzy";
import "../../styles/settings/plugin-selector";
import { SelectSheet } from "../pickers/select-sheet";
import { editSearchLine, type LineState } from "../settings/line-edit";

/** A plugin a marketplace offers. */
export interface PluginItem {
	readonly plugin: { readonly name: string; readonly version?: string; readonly description?: string };
	readonly marketplace: string;
	/** The install scope this entry stands for (appended to its label, passed to `onSelect`). */
	readonly scope?: "user" | "project";
}

export interface PluginSelectorCallbacks {
	onSelect(pluginName: string, marketplace: string, scope?: "user" | "project"): void;
	onCancel(): void;
}

/** Keys the picker itself moves its selection with or confirms on: they never reach the search. */
const PICKER_KEYS: ReadonlySet<string> = new Set(["up", "down", "pageUp", "pageDown", "enter", "home", "end"]);

export function PluginSelector(props: {
	marketplaceCount: number;
	plugins: readonly PluginItem[];
	installedIds: ReadonlySet<string>;
	callbacks: PluginSelectorCallbacks;
}): JSXNode {
	const byId = new Map<string, PluginItem>();
	const items: TspPickerItem[] = [];
	const labels: Record<string, { label: string; detail?: string }> = {};
	const searchText = new Map<string, string>();
	for (const entry of props.plugins) {
		const { plugin, marketplace, scope } = entry;
		const id = scope ? `${plugin.name}@${marketplace}#${scope}` : `${plugin.name}@${marketplace}`;
		const installed = props.installedIds.has(`${plugin.name}@${marketplace}`);
		byId.set(id, entry);
		items.push({
			id,
			label: plugin.name,
			...(plugin.description ? { detail: plugin.description } : {}),
			badges: [
				...(plugin.version ? [{ text: plugin.version }] : []),
				...(installed ? [{ text: "installed", tone: "success" as const }] : []),
				...(scope ? [{ text: scope, tone: "accent" as const }] : []),
			],
			facts: { marketplace },
		});
		labels[id] = {
			label: `${plugin.name}${plugin.version ? `@${plugin.version}` : ""}${installed ? " [installed]" : ""}${scope ? ` [${scope}]` : ""}`,
			detail: plugin.description,
		};
		searchText.set(id, `${plugin.name} ${marketplace} ${plugin.description ?? ""}`);
	}
	if (items.length === 0) {
		const detail =
			props.marketplaceCount === 0
				? "Add a marketplace first: /marketplace add <source>"
				: "Configured marketplaces have no plugins";
		items.push({ id: "__empty__", label: "No plugins available", detail, disabled: true });
		labels.__empty__ = { label: "No plugins available", detail };
	}

	const search = signal<LineState>({ text: "", cursor: 0 });
	const shown = computed<readonly TspPickerItem[]>(() => {
		const query = search().text.trim();
		// With no plugins the list holds only its placeholder, which keeps explaining why (e.g. no marketplace).
		if (!query || byId.size === 0) return items;
		return fuzzyFilter(items, query, item => searchText.get(item.id) ?? "");
	});
	const selected = signal<string | null>(items[0]?.id ?? null);
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		// The configured cancel key reaches the sheet, which closes; it never lands in the query.
		if (matchesSelectCancel(key)) return false;
		// The configured confirm key reaches the picker's confirm action, even when it is a printable key.
		if (getKeybindings().matches(key, "tui.select.confirm")) return false;
		// Typed text filters even when it collides with a navigation binding; other picker keys stay with the picker.
		const typed = key.text !== undefined && key.text.length > 0;
		if (!typed && (PICKER_KEYS.has(key.id) || PICKER_KEYS.has(selectKeyId(key)))) return false;
		const next = editSearchLine(search(), key);
		if (!next) return false;
		const changed = next.text !== search().text;
		search.set(next);
		// The highlight stays on its plugin while it still matches, else moves to the best match.
		if (changed && !shown().some(item => item.id === selected())) selected.set(shown()[0]?.id ?? null);
		return true;
	};

	return (
		<col onKey={onKey}>
			<SelectSheet
				title="Plugins"
				icon="plus"
				noun="plugins"
				items={shown}
				empty="No matching plugins"
				selected={selected}
				query={() => search().text}
				cursor={() => search().cursor}
				columns={[{ id: "marketplace", format: "dim" }]}
				confirmLabel="Install"
				term={{ look: "plugins", labels }}
				onPick={id => {
					const entry = byId.get(id);
					if (entry) props.callbacks.onSelect(entry.plugin.name, entry.marketplace, entry.scope);
				}}
				acceptCancelAction={false}
				onCancel={props.callbacks.onCancel}
			/>
		</col>
	);
}
