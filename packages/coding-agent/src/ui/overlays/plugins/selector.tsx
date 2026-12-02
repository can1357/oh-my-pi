/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The marketplace plugin selector: every plugin the configured marketplaces offer (version, install state and
 * scope as badges); picking one installs it. The terminal draws the `plugins` look; typed text filters the list.
 */
import { batch, computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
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

/** Keys the picker's widget navigates with; the search field never takes them. */
const NAVIGATE_KEYS: ReadonlySet<string> = new Set(["home", "end"]);

export function PluginSelector(props: {
	marketplaceCount: number;
	plugins: readonly PluginItem[];
	installedIds: ReadonlySet<string>;
	callbacks: PluginSelectorCallbacks;
}): JSXNode {
	const search = signal<LineState>({ text: "", cursor: 0 });
	const visible = computed<readonly PluginItem[]>(() => {
		const query = search().text.trim();
		if (!query) return props.plugins;
		return fuzzyFilter([...props.plugins], query, entry =>
			`${entry.plugin.name} ${entry.plugin.description ?? ""} ${entry.marketplace}`.trim(),
		);
	});
	const idOf = (entry: PluginItem): string =>
		entry.scope
			? `${entry.plugin.name}@${entry.marketplace}#${entry.scope}`
			: `${entry.plugin.name}@${entry.marketplace}`;
	const selected = signal<string | null>(props.plugins.length > 0 ? idOf(props.plugins[0]!) : null);
	const items = (): TspPickerItem[] => {
		const list: TspPickerItem[] = [];
		for (const entry of visible()) {
			const { plugin, marketplace, scope } = entry;
			const id = idOf(entry);
			const installed = props.installedIds.has(`${plugin.name}@${marketplace}`);
			list.push({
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
		}
		if (list.length === 0) {
			const query = search().text.trim();
			const detail =
				query !== ""
					? "No matching plugins"
					: props.marketplaceCount === 0
						? "Add a marketplace first: /marketplace add <source>"
						: "Configured marketplaces have no plugins";
			list.push({ id: "__empty__", label: "No plugins available", detail, disabled: true });
		}
		return list;
	};
	const labels = (): Record<string, { label: string; detail?: string }> => {
		const map: Record<string, { label: string; detail?: string }> = {};
		for (const entry of visible()) {
			const { plugin, marketplace, scope } = entry;
			const installed = props.installedIds.has(`${plugin.name}@${marketplace}`);
			map[idOf(entry)] = {
				label: `${plugin.name}${plugin.version ? `@${plugin.version}` : ""}${installed ? " [installed]" : ""}${scope ? ` [${scope}]` : ""}`,
				detail: plugin.description,
			};
		}
		if (visible().length === 0) {
			const query = search().text.trim();
			map.__empty__ = {
				label: "No plugins available",
				detail:
					query !== ""
						? "No matching plugins"
						: props.marketplaceCount === 0
							? "Add a marketplace first: /marketplace add <source>"
							: "Configured marketplaces have no plugins",
			};
		}
		return map;
	};
	/** Keys the picker's widget did not take: edits to the search field. */
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release" || NAVIGATE_KEYS.has(key.id)) return false;
		const next = editSearchLine(search(), key);
		if (!next) return false;
		batch(() => {
			search.set(next);
			const list = visible();
			const current = selected();
			if (current === null || !list.some(entry => idOf(entry) === current)) {
				selected.set(list.length > 0 ? idOf(list[0]!) : null);
			}
		});
		return true;
	};
	return (
		<SelectSheet
			title="Plugins"
			icon="plus"
			noun="plugins"
			items={items}
			selected={selected}
			columns={[{ id: "marketplace", format: "dim" }]}
			confirmLabel="Install"
			term={() => ({ look: "plugins" as const, labels: labels() })}
			query={() => search().text}
			cursor={() => search().cursor}
			onKey={onKey}
			onPick={id => {
				const entry = visible().find(item => idOf(item) === id);
				if (entry) props.callbacks.onSelect(entry.plugin.name, entry.marketplace, entry.scope);
			}}
			acceptCancelAction={false}
			onCancel={props.callbacks.onCancel}
		/>
	);
}
