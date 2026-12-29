import type { KeyEvent, Signal, UiEvent, UiNode } from "@oh-my-pi/pi-tui";
import { signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, bubblePaste, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { widgetFor, widgetState } from "@oh-my-pi/pi-tui/term/widgets";
import type { AutocompleteItem, AutocompleteProvider } from "../../../src/ui/composer";

/** Raw sequences of named keys (kitty keyboard protocol active). */
export const KEYS: Record<string, string> = {
	left: "\x1b[D",
	right: "\x1b[C",
	up: "\x1b[A",
	down: "\x1b[B",
	home: "\x1b[H",
	end: "\x1b[F",
	wordLeft: "\x1bb",
	wordRight: "\x1bf",
	ctrlLeft: "\x1b[1;5D",
	ctrlRight: "\x1b[1;5C",
	enter: "\r",
	shiftEnter: "\x1b[13;2u",
	altEnter: "\x1b\r",
	ctrlJ: "\n",
	backspace: "\x7f",
	delete: "\x1b[3~",
	ctrlW: "\x17",
	ctrlU: "\x15",
	ctrlK: "\x0b",
	ctrlY: "\x19",
	altY: "\x1by",
	ctrlA: "\x01",
	ctrlE: "\x05",
	tab: "\t",
	esc: "\x1b",
};

/** A key event as the driver decodes `raw`. */
export function key(raw: string): KeyEvent {
	const event = decodeKey(raw, { kitty: true, backspaceIsCtrl: false });
	if (!event) throw new Error(`undecodable key ${JSON.stringify(raw)}`);
	return event;
}

/** Feed a key to the focused `field` under `root` as the terminal backend routes it. */
export function sendKey(root: UiNode, field: UiNode, event: KeyEvent): boolean {
	const path = pathTo([root], field);
	if (bubbleKey(path, event)) return true;
	return widgetFor(field)?.key?.(field, event, widgetContext(path)) ?? false;
}

/** Feed a bracketed paste. */
export function sendPaste(root: UiNode, field: UiNode, text: string): void {
	const path = pathTo([root], field);
	if (bubblePaste(path, { text })) return;
	widgetFor(field)?.paste?.(field, { text }, widgetContext(path));
}

function widgetContext(path: readonly UiNode[]) {
	const node = path[path.length - 1]!;
	return {
		emit: (event: UiEvent) => void bubbleEvent(path, event),
		state: <T>(name: string, init: () => T) => {
			const map = widgetState(node);
			let value = map.get(name);
			if (!value) {
				value = signal<unknown>(init());
				map.set(name, value);
			}
			return value as Signal<T>;
		},
		keypath: keypathOf(path),
		focus: () => {},
		pageRows: 28,
	};
}

interface ProviderInputs {
	readonly commands: AutocompleteItem[];
	readonly files: AutocompleteItem[];
}

/** `/name` at the first line's start lists commands, `@path` lists files (prefix, or contained for files). */
export function fixtureProvider(inputs: ProviderInputs): AutocompleteProvider {
	const match = (lines: string[], line: number, col: number) => {
		const before = (lines[line] ?? "").slice(0, col);
		const slash = line === 0 ? /^\/(\S*)$/.exec(before) : null;
		if (slash) return { kind: "slash" as const, prefix: `/${slash[1]}` };
		const at = /(?:^|\s)@(\S*)$/.exec(before);
		if (at) return { kind: "file" as const, prefix: `@${at[1]}` };
		return null;
	};
	return {
		async getSuggestions(lines, line, col) {
			const m = match(lines, line, col);
			if (!m) return null;
			const q = m.prefix.slice(1).toLowerCase();
			const pool = m.kind === "slash" ? inputs.commands : inputs.files;
			const items = pool.filter(
				i => i.value.toLowerCase().startsWith(q) || (m.kind === "file" && i.value.toLowerCase().includes(q)),
			);
			return items.length ? { items, prefix: m.prefix } : null;
		},
		applyCompletion(lines, line, col, item, prefix) {
			const text = lines[line] ?? "";
			const insert = `${prefix[0]}${item.value}${item.value.endsWith("/") ? "" : " "}`;
			const start = col - prefix.length;
			const next = [...lines];
			next[line] = text.slice(0, start) + insert + text.slice(col);
			return { lines: next, cursorLine: line, cursorCol: start + insert.length };
		},
	};
}

/** Let pending completions resolve (they run on microtasks). */
export async function settle(): Promise<void> {
	for (let i = 0; i < 16; i++) await Promise.resolve();
}
