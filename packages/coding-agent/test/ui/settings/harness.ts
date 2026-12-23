import { batch, type KeyEvent, type Signal, signal, type UiEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { decodeMouse } from "@oh-my-pi/pi-tui/driver/input/mouse";
import { type PaintEnvironment, paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { type WidgetContext, widgetFor, widgetState } from "@oh-my-pi/pi-tui/term/widgets";

/** A screen under test: its root node. */
export interface Driven {
	readonly root: UiNode;
	readonly height?: number;
	readonly key?: (key: KeyEvent) => void;
	readonly event?: (event: UiEvent) => void;
}

function widgetContext(root: UiNode, node: UiNode): WidgetContext {
	const path = pathTo([root], node);
	return {
		emit: (event: UiEvent) => {
			bubbleEvent(path, event);
		},
		state: <T>(name: string, init: () => T): Signal<T> => {
			const map = widgetState(node);
			let value = map.get(name) as Signal<T> | undefined;
			if (!value) {
				value = signal(init());
				map.set(name, value as Signal<unknown>);
			}
			return value;
		},
		keypath: keypathOf(path),
		focus: () => {},
		pageRows: 38,
	};
}

/** Deliver raw input bytes the way the terminal backend would. */
export function sendInput(env: PaintEnvironment, driven: Driven, raw: string, geometryWidth: number): void {
	const root = driven.root;
	batch(() => {
		const mouse = decodeMouse(raw);
		if (mouse) {
			const block = paintNode(env, root, geometryWidth, driven.height);
			const hits = block.hits ?? [];
			for (let i = hits.length - 1; i >= 0; i--) {
				const hit = hits[i]!;
				const row = mouse.row - hit.row;
				const col = mouse.col - hit.col;
				if (row < 0 || col < 0 || row >= hit.height || col >= hit.width) continue;
				const widget = widgetFor(hit.node);
				if (widget?.mouse?.(hit.node, mouse, { row, col }, widgetContext(root, hit.node), hit)) return;
				if (mouse.action === "press" && mouse.button === "left" && hit.item !== undefined) {
					const path = pathTo([root], hit.node);
					bubbleEvent(path, { type: "select", key: keypathOf(path), item: hit.item });
				}
				return;
			}
			return;
		}
		const key = decodeKey(raw, { kitty: false, backspaceIsCtrl: false });
		if (!key) return;
		if (driven.key) {
			driven.key(key);
			return;
		}
		if (bubbleKey([root], key)) return;
		widgetFor(root)?.key?.(root, key, widgetContext(root, root));
	});
}
