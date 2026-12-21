/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Move the session to another directory: a path field over filtered directory suggestions. ↑/↓ choose, Tab
 * accepts the highlighted one into the field, Enter confirms it (the typed path when none match), ctrl+g cancels.
 */
import { type JSXNode, signal, untrack } from "@oh-my-pi/pi-tui";
import type {
	MoveDirectoryEntry,
	MoveDirectorySource,
	MoveOverlayResult,
} from "../../../modes/view-model/overlays/move-overlay";
import { ActionButton, applyEdit, type LineValue } from "./common";
import { editLine } from "../settings/line-edit";
import "../../styles/panels/move-overlay";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { actionKbd, actionKeyId, cancelKbd, confirmKbd } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";

const MAX_RESULTS = 8;

export interface MoveOverlayProps {
	readonly cwd: string;
	readonly source: MoveDirectorySource;
	/** The chosen directory; undefined when cancelled. */
	onDone(result: MoveOverlayResult | undefined): void;
}

export function MoveOverlay(props: MoveOverlayProps): JSXNode {
	const line = signal<LineValue>({ text: "", cursor: 0 });
	const search = (query: string): MoveDirectoryEntry[] => props.source.search(query, props.cwd, MAX_RESULTS);
	const results = signal<readonly MoveDirectoryEntry[]>(search(""));
	const selected = signal<string | null>(untrack(results)[0]?.value ?? null);
	const setText = (value: string, at: number) => {
		line.set({ text: value, cursor: at });
		const found = search(value);
		results.set(found);
		selected.set(found[0]?.value ?? null);
	};
	/** Apply an edited line: a text change re-searches, a cursor move only moves. */
	const edit = (next: LineValue | undefined): boolean => {
		if (!next) return false;
		if (next.text !== untrack(line).text) setText(next.text, next.cursor);
		else line.set(next);
		return true;
	};
	const move = (delta: number) => {
		const list = untrack(results);
		const at = list.findIndex(entry => entry.value === untrack(selected));
		if (at >= 0) selected.set(list[Math.max(0, Math.min(list.length - 1, at + delta))]!.value);
	};
	const selectResult = (value: string): boolean => {
		if (!untrack(results).some(entry => entry.value === value)) return false;
		selected.set(value);
		return true;
	};
	const accept = () => {
		const value = untrack(selected);
		if (value !== null) setText(value, value.length);
	};
	const confirm = () => {
		const directory = untrack(selected) ?? untrack(line).text.trim();
		props.onDone(directory ? { directory } : undefined);
	};
	const keys: Record<string, () => void> = { up: () => move(-1), down: () => move(1), tab: accept, enter: confirm };
	return (
		<card
			role="omp.dialog.move"
			head="Move to directory"
			onKey={key => {
				if (matchesSelectCancel(key) || key.id === "ctrl+g") {
					props.onDone(undefined);
					return true;
				}
				const run = keys[selectKeyId(key)];
				if (run) {
					run();
					return true;
				}
				return edit(editLine(untrack(line), key));
			}}
			onPaste={paste => {
				const { text: value, cursor: at } = untrack(line);
				const clean = paste.text.replace(/[\r\n]+/g, "");
				setText(`${value.slice(0, at)}${clean}${value.slice(at)}`, at + clean.length);
				return true;
			}}
			onAction={act => {
				if (act === "accept") accept();
				else if (act === "confirm") confirm();
				else if (act === "cancel") props.onDone(undefined);
			}}
		>
			<col role="omp.form.field" gap="sm">
				<input
					prompt="Path: "
					sendable={false}
					text={() => line().text}
					cursor={() => line().cursor}
					onEdit={change => {
						edit(applyEdit(untrack(line), change));
					}}
				/>
				<text hidden text="" />
			</col>
			<list
				key="results"
				selected={selected}
				onSelect={selectResult}
				onActivate={item => {
					if (selectResult(item)) confirm();
				}}
				empty={() => (line().text === "" ? undefined : [{ s: "dim", t: "No matching directories" }])}
			>
				{() =>
					results().map(entry => (
						<item key={entry.value} label={entry.label} detail={[{ s: "path", t: entry.value }]} />
					))
				}
			</list>
			<row align="center" gap="md" wrap>
				<text spans={[{ s: "dim", t: "Type to filter" }]} />
				<row key="hints" role="omp.overlay.hints" gap="md" wrap>
					<row align="center" gap="xs">
						<kbd keys={actionKbd("tui.select.up", "up")} />
						<kbd keys={actionKbd("tui.select.down", "down")} />
						<text spans={[{ s: "muted", t: "navigate" }]} />
					</row>
				</row>
			</row>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<ActionButton id="accept" label="Accept" title="Accept  ⇥" keys={["tab"]} />
				<spacer grow={1} />
				<ActionButton
					id="cancel"
					label="Cancel"
					title={`Cancel  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					keys={cancelKbd()}
				/>
				<ActionButton
					id="confirm"
					label="Confirm"
					title={`Confirm  ${keyTitle(actionKeyId("tui.select.confirm", "enter"))}`}
					tone="accent"
					keys={confirmKbd()}
				/>
			</row>
		</card>
	);
}
