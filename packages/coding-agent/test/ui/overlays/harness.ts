import type { UiNode } from "@oh-my-pi/pi-tui";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";

const KEY_CONTEXT = { kitty: false, backspaceIsCtrl: false };

/** A key event from raw bytes, as the driver decodes it. */
export function keyFromRaw(raw: string) {
	const key = decodeKey(raw, KEY_CONTEXT);
	if (!key) throw new Error(`undecodable key ${JSON.stringify(raw)}`);
	return key;
}

/** Find the node at `keypath` below `root` (`""` is the root). */
export function nodeAtKeypath(root: UiNode, keypath: string): UiNode | undefined {
	if (keypath === "") return root;
	let node: UiNode | undefined = root;
	for (const segment of keypath.split("/")) {
		const children: readonly UiNode[] = node!.children();
		node = children.find(child => child.key() === segment) ?? children[Number(segment)];
		if (!node) return undefined;
		if (node.key() !== undefined && node.key() !== segment) return undefined;
	}
	return node;
}
