/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The completion popup's list (`omp.autocomplete`): the composer's `/command`
 * and path rows, and the `@` paths of dialog fields (ask answers and notes).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { joinText } from "@oh-my-pi/pi-tui/text/spans";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { flattenLine } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { PopupItemTerm, PopupTerm } from "../styles/composer/popup";
import "../styles/composer/popup";
import { actionKey } from "../keys/hints";
import type { AutocompleteItem } from "./autocomplete";

/** `text` as one plain line: control sequences dropped, whitespace runs collapsed. */
export function plainLine(text: string): string {
	return flattenLine(stripControl(text));
}

export interface CompletionPopupProps {
	readonly items: readonly AutocompleteItem[];
	readonly selected: number;
	/** The typed part a label starts with, lowercased: marked on the rows. */
	readonly mark: string;
	/** Keypath of the field the popup hangs under, from the popup's parent. */
	readonly caret: string;
	readonly maxLines: number;
	readonly term: PopupTerm;
	/** A click on a row: complete it, as Tab does. */
	onPick(index: number): void;
	/**
	 * A row activated (a double click; Tern's phone strip sends it for a tap): Enter on that row,
	 * which runs a command. Without it activating picks.
	 */
	onRun?(index: number): void;
}

function predictionHint(): JSXNode | null {
	const insert = [actionKey("tui.input.submit"), actionKey("tui.input.tab")].filter(Boolean).join(" / ");
	const cancel = actionKey("tui.select.cancel");
	const move = actionKey("tui.select.up") + actionKey("tui.select.down");
	if (!insert && !cancel && !move) return null;
	const actions: TspSpan[] = [];
	if (insert) actions.push({ s: "accent", t: insert }, { s: "muted", t: " Insert" });
	if (cancel) actions.push({ s: "muted", t: `${insert ? "   " : ""}${cancel} Dismiss` });
	return (
		<row key="hint" justify="between" gap="sm">
			{actions.length > 0 && <text key="actions" spans={actions} wrap="none" truncate="end" />}
			{move && <text key="move" text={`${move} Navigate`} tone="muted" wrap="none" truncate="end" />}
		</row>
	);
}

export function CompletionPopup(props: CompletionPopupProps): JSXNode {
	const { items, mark } = props;
	const predictions = props.term.predictions;
	const hint = predictions ? predictionHint() : undefined;
	const cursor = predictions ? `${currentTheme().symbols.symbol("nav.cursor")} ` : "";
	const indent = predictions ? " ".repeat(visibleWidth(cursor)) : "";
	const pick = (value: string) => {
		const index = items.findIndex(item => item.value === value);
		if (index !== -1) props.onPick(index);
	};
	const run = (value: string) => {
		const index = items.findIndex(item => item.value === value);
		if (index !== -1) (props.onRun ?? props.onPick)(index);
	};
	return (
		<overlay key="complete" role="omp.autocomplete" anchor={{ caret: props.caret }} term={props.term}>
			<col role="omp.select">
				{predictions && (
					<row key="title" justify="between" gap="sm">
						<text key="heading" text="Suggested follow-ups" tone="accent" wrap="none" truncate="end" />
						<text
							key="position"
							text={`${props.selected + 1} of ${items.length}`}
							tone="muted"
							shrink={0}
							wrap="none"
						/>
					</row>
				)}
				<list
					key="list"
					empty="No items"
					max={{ lines: props.maxLines }}
					selected={items[props.selected]?.value}
					onSelect={pick}
					onActivate={run}
				>
					{items.map((item, index) => {
						const rowLabel = item.label ?? item.value;
						const label = plainLine(rowLabel);
						const glyph = item.icon && plainLine(item.icon);
						// The terminal look keeps the row as listed; Tern gets a live `Label: state`
						// description split into the static detail and the state as the item's value.
						const term: PopupItemTerm = {
							...(glyph ? { glyph } : {}),
							label: predictions ? label : rowLabel,
							detail: item.description ?? "",
						};
						const marked = mark !== "" && label.toLowerCase().startsWith(mark) ? mark.length : 0;
						const spans: TspSpan[] = marked === 0 ? [{ t: label }] : [{ s: "mark", t: label.slice(0, marked) }];
						if (marked > 0 && marked < label.length) spans.push({ t: label.slice(marked) });
						if (glyph && !item.iconName) spans.unshift({ s: "muted", t: `${glyph} ` });
						if (predictions) spans.unshift({ s: "accent", t: index === props.selected ? cursor : indent });
						const detail = plainLine(item.nativeDetail ?? item.description ?? "");
						const state = typeof item.state === "string" ? plainLine(item.state) : item.state;
						return (
							<item
								key={item.value}
								icon={item.iconName || undefined}
								label={spans}
								term={term}
								detail={detail ? [{ s: "muted", t: detail }] : undefined}
								value={state ? joinText([state], "", "muted") : undefined}
							/>
						);
					})}
				</list>
				{hint && <rule key="divider" />}
				{hint}
			</col>
		</overlay>
	);
}
