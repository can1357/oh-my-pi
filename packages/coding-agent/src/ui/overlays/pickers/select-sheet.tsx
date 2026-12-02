/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The selector sheet (thinking level, queue mode, theme, accounts, plugins, …): a `picker` keyed
 * {@link PICKER_KEY} in a column. It owns the selection: `select` moves it (previewed through `onHighlight`),
 * `activate` or the `confirm` action picks, `close`/`cancel` cancels; other keypaths' events are not its own.
 */
import { type JSXNode, read, type Reactive, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { PickerTerm } from "@oh-my-pi/pi-tui/term/painters/picker";
import type { TspPickerAction, TspPickerColumn, TspPickerItem, TspPickerProps } from "@oh-my-pi/pi-wire";
import { cancelKbd, confirmKbd } from "../../keys/hints";

/** Key of the picker child; its events arrive at this keypath. */
export const PICKER_KEY = "picker";

/** Keycaps as a picker action carries them: Escape is the wire's `esc` keycap. */
export function pickerKeys(keys: readonly string[]): string[] {
	return keys.map(key => (key === "escape" ? "esc" : key));
}

/** A picker action button. */
export function pickerAction(
	id: string,
	label: string,
	key: string | readonly string[] | undefined,
	extra?: Omit<TspPickerAction, "id" | "label" | "keys">,
): TspPickerAction {
	const keys = key === undefined ? undefined : pickerKeys(typeof key === "string" ? [key] : key);
	return { id, label, ...(keys ? { keys } : {}), ...extra };
}

/** The `Close` action every sheet ends its bar with, on the selector cancel key (`tui.select.cancel`). */
export function closeAction(label = "Close"): TspPickerAction {
	return pickerAction("close", label, cancelKbd(), { end: true });
}

/** What a select sheet shows. */
export interface SelectSheetProps {
	readonly title: string;
	readonly subtitle?: Reactive<TspPickerProps["subtitle"]>;
	readonly icon?: string;
	readonly noun?: string;
	readonly layout?: TspPickerProps["layout"];
	readonly items: Reactive<readonly TspPickerItem[]>;
	readonly empty?: string;
	/** Items in use; the first is selected at open (default: the first item). */
	readonly current?: readonly string[];
	/** The selection, when the host reads it too. */
	readonly selected?: Signal<string | null>;
	readonly columns?: readonly TspPickerColumn[];
	/** The primary action's label (default `Select`). */
	readonly confirmLabel?: string;
	/** The action bar (default: confirm and close); acts besides confirm/close/cancel go to `onAction`. */
	readonly actions?: Reactive<readonly TspPickerAction[]>;
	/** The search text (omp's filter); absent or null: no search field. */
	readonly query?: Reactive<string | null>;
	/** The search field's placeholder. */
	readonly placeholder?: string;
	/** The search caret (UTF-16 offset). */
	readonly cursor?: Reactive<number>;
	/** Key events on the picker (returning true consumes them); used to own the search field. */
	readonly onKey?: TspPickerProps["onKey"];
	readonly term?: Reactive<PickerTerm>;
	onPick(id: string): void;
	/** Treat the legacy `cancel` action as `close` (default: true). */
	readonly acceptCancelAction?: boolean;
	onCancel(): void;
	onHighlight?(id: string): void;
	onAction?(act: string): void;
}

/** A select sheet (see the module docs). */
export function SelectSheet(props: SelectSheetProps): JSXNode {
	const items = (): readonly TspPickerItem[] => read(props.items);
	const has = (id: string | undefined): id is string => items().some(item => item.id === id);
	const initial = props.current?.[0];
	const selected = props.selected ?? signal<string | null>(has(initial) ? initial : (items()[0]?.id ?? null));
	const actions = props.actions ?? [
		pickerAction("confirm", props.confirmLabel ?? "Select", confirmKbd(), { primary: true }),
		closeAction(),
	];
	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={props.title}
				subtitle={() => read(props.subtitle)}
				icon={props.icon}
				noun={props.noun ?? "options"}
				size="md"
				layout={props.layout ?? "rows"}
				preview="none"
				query={() => (props.query === undefined ? null : read(props.query))}
				cursor={() => (props.query === undefined ? undefined : (read(props.cursor) ?? 0))}
				placeholder={props.placeholder}
				onKey={props.onKey}
				items={items}
				selected={selected}
				current={props.current}
				empty={props.empty}
				columns={props.columns}
				actions={() => read(actions)}
				confirm={null}
				term={() => read(props.term)}
				onSelect={id => {
					if (!has(id)) return;
					selected.set(id);
					props.onHighlight?.(id);
				}}
				onActivate={id => {
					if (!has(id)) return;
					selected.set(id);
					props.onPick(id);
				}}
				onAction={act => {
					if (act === "close" || (act === "cancel" && props.acceptCancelAction !== false)) props.onCancel();
					else if (act === "confirm") {
						const id = selected();
						if (id !== null) props.onPick(id);
					} else props.onAction?.(act);
				}}
			/>
		</col>
	);
}
