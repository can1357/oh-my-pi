/**
 * The word filter the transcript selectors (`/rewind`, `/copy`) open with `f`: how a query matches a turn,
 * and the keys while the filter field is up (↑/↓ step the matches, ←/→ the user turns among them, anything
 * else edits the query).
 */
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import {
	appToolsExpandKeys,
	matchesAnyKey,
	matchesSelectCancel,
	selectKeyId,
} from "../../../config/keybindings/matchers";
import { editLine, type LineState } from "../settings/line-edit";

/** Word patterns of a filter query, matched against lowercased text: whole Latin words, substrings otherwise. */
export function filterPatterns(query: string): RegExp[] {
	return query
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.map(word => {
			const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			return /^[\p{Script=Latin}\p{N}_]+$/u.test(word)
				? new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u")
				: new RegExp(escaped, "u");
		});
}

/** The index in `shown` (ascending) nearest `from` in direction `delta` that `accept` takes. */
export function stepShown(
	shown: readonly number[],
	from: number,
	delta: -1 | 1,
	accept: (index: number) => boolean,
): number | undefined {
	return delta < 0
		? shown.findLast(index => index < from && accept(index))
		: shown.find(index => index > from && accept(index));
}

/** Where the outline rests after the query changed: `from` while it matches, else the newest match above it, else the newest. */
export function restOnMatch(shown: readonly number[], from: number): number {
	return shown.includes(from) ? from : (shown.findLast(index => index < from) ?? shown.at(-1) ?? from);
}

/** What the filter field's keys do. */
export interface TurnFilterHandlers {
	close(): void;
	accept(): void;
	toggleExpanded(): void;
	step(delta: -1 | 1, userTurnsOnly: boolean): void;
	edit(line: LineState): void;
}

/** A key pressed while the filter field holds `line`; the field takes every key. */
export function handleTurnFilterKey(line: LineState, key: KeyEvent, on: TurnFilterHandlers): void {
	if (matchesSelectCancel(key)) return on.close();
	if (matchesAnyKey(key, appToolsExpandKeys())) return on.toggleExpanded();
	const id = selectKeyId(key);
	switch (id) {
		case "enter":
			return on.accept();
		case "up":
		case "left":
			return on.step(-1, id === "left");
		case "down":
		case "right":
			return on.step(1, id === "right");
		case "backspace":
			if (line.text.length === 0) return on.close();
	}
	const next = editLine(line, key);
	if (next) on.edit(next);
}
