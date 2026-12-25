/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Spotlight picker: the shaped results with an original of a read group or a whole work run, each with its
 * outcome; picking one opens its Spotlight sheet (its own original beside its own reduced text).
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { type SpotlightGroupItem, spotlightOutcome } from "../../transcript/figures/spotlight";
import { SelectSheet } from "./select-sheet";

export interface SpotlightPickerProps {
	readonly items: readonly SpotlightGroupItem[];
	/** A whole run's totals, over the list; absent for a read group's files. */
	readonly summary?: string;
	/** The result selected at open (the one last viewed); default the first. */
	readonly selected?: SpotlightGroupItem;
	onPick(item: SpotlightGroupItem): void;
	onCancel(): void;
}

export function SpotlightPicker(props: SpotlightPickerProps): JSXNode {
	// Rows go by position: results of one run may share a call id.
	const items: TspPickerItem[] = props.items.map((item, i) => ({
		id: String(i),
		label: item.label,
		detail: spotlightOutcome(item.spotlight),
		mono: true,
		...(item.spotlight.holdout || item.spotlight.gated ? { tone: "muted" as const } : {}),
	}));
	const at = props.selected ? props.items.indexOf(props.selected) : -1;
	return (
		<SelectSheet
			title="Spotlight"
			subtitle={props.summary}
			icon="star"
			noun={props.summary === undefined ? "files" : "results"}
			items={items}
			selected={signal<string | null>(items[Math.max(at, 0)]?.id ?? null)}
			confirmLabel="Open"
			term={{ title: "Spotlight", hint: null }}
			onPick={id => {
				const item = props.items[Number(id)];
				if (item) props.onPick(item);
			}}
			onCancel={props.onCancel}
		/>
	);
}
