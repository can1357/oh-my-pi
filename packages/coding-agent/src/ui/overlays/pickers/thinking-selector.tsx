/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The thinking level selector: the configured levels the model offers, each
 * with a depth meter (off empty to max full; non-depth modes have none).
 */
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { SelectSheet } from "./select-sheet";

export interface ThinkingSelectorProps {
	readonly current: ConfiguredThinkingLevel | undefined;
	readonly levels: readonly ConfiguredThinkingLevel[];
	readonly cappedEfforts: readonly Effort[];
	onSelect(level: ConfiguredThinkingLevel): void;
	onCancel(): void;
}

export function ThinkingSelector(props: ThinkingSelectorProps): JSXNode {
	const hint = props.cappedEfforts.length ? `Session cap blocks: ${props.cappedEfforts.join(", ")}` : undefined;
	const items: TspPickerItem[] = props.levels.map(level => {
		const meta = getConfiguredThinkingLevelMetadata(level);
		const item: TspPickerItem = { id: meta.value, label: meta.label, detail: meta.description };
		if (level === AUTO_THINKING || level === Effort.Persistent) return item;
		const depth =
			level === "off" || level === "inherit" ? 0 : (STANDARD_EFFORTS.indexOf(level) + 1) / STANDARD_EFFORTS.length;
		return { ...item, facts: { depth } };
	});
	return (
		<SelectSheet
			title="Thinking level"
			subtitle={hint}
			icon="brain"
			noun="levels"
			items={items}
			current={props.current ? [props.current] : []}
			columns={[{ id: "depth", format: "bar" }]}
			term={{ title: "Thinking Level", hint: hint ?? null, hintWrap: true }}
			onPick={id => props.onSelect(id as ConfiguredThinkingLevel)}
			onCancel={props.onCancel}
		/>
	);
}
