/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The marketplace plugin selector: every plugin the configured marketplaces offer (version, install state and
 * scope as badges); picking one installs it. The terminal draws the `plugins` look. Typing filters the list.
 */
import { type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { fuzzyFilter } from "../../../utils/fuzzy";
import "../../styles/settings/plugin-selector";
import { editSearchLine, type LineState } from "../settings/line-edit";
import { SelectSheet } from "../pickers/select-sheet";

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

export function PluginSelector(props: {
	marketplaceCount: number;
	plugins: readonly PluginItem[];
	installedIds: ReadonlySet<string>;
	callbacks: PluginSelectorCallbacks;
}): JSXNode {
	const search = signal<LineState>({ text: "", cursor: 0 });
	const shown = (): readonly PluginItem[] => {
		const query = search().text.trim();
		return query ? fuzzyFilter([...props.plugins], query, entry => `${entry.plugin.name} ${entry.plugin.description ?? ""}`) : props.plugins;
	};
	const onKey = (key: KeyEvent): boolean => {
		if (matchesSelectCancel(key)) return false;
		const next = editSearchLine(search(), key);
		if (!next) return false;
		search.set(next);
		return true;
	};
	const byId = new Map<string, PluginItem>();
	const items: TspPickerItem[] = [];
	const labels: Record<string, { label: string; detail?: string }> = {};
	for (const entry of shown()) {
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
	}
	if (items.length === 0 && search().text.trim().length === 0) {
		const detail =
			props.marketplaceCount === 0
				? "Add a marketplace first: /marketplace add <source>"
				: "Configured marketplaces have no plugins";
		items.push({ id: "__empty__", label: "No plugins available", detail, disabled: true });
		labels.__empty__ = { label: "No plugins available", detail };
	}
	return (
		<SelectSheet
			title="Plugins"
			icon="plus"
			noun="plugins"
			items={items}
			query={() => (search().text.length > 0 ? search().text : null)}
			cursor={() => search().cursor}
			placeholder="Type to search"
			onKey={onKey}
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
	);
}
