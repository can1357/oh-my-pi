/** @jsxImportSource @oh-my-pi/pi-tui */
/** The /marketplace Plugins picker takes typed characters into its search and filters the list (issue #21395). */
import { describe, expect, test } from "bun:test";
import { createRoot, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { type PluginItem, PluginSelector } from "../../../src/ui/overlays/plugins/selector";

const KEY_CONTEXT = { kitty: false, backspaceIsCtrl: false };

/** Thirty plugins: the last ones sit below the first painted page. */
const plugins: PluginItem[] = Array.from({ length: 30 }, (_, i) => ({
	plugin: { name: `plugin-${String(i).padStart(2, "0")}`, version: "1.0.0" },
	marketplace: "omp",
}));

function findKind(node: UiNode, kind: string): UiNode | undefined {
	if (node.kind === kind) return node;
	for (const child of node.children()) {
		const hit = findKind(child, kind);
		if (hit) return hit;
	}
	return undefined;
}

describe("/marketplace plugin picker search", () => {
	test("typing a plugin name that is off the visible page filters the list to it", () => {
		const env = corpusEnvironment("dark");
		const root = createRoot(
			() =>
				(
					<PluginSelector
						marketplaceCount={1}
						plugins={plugins}
						installedIds={new Set()}
						callbacks={{ onSelect: () => {}, onCancel: () => {} }}
					/>
				) as UiNode,
		);
		const picker = findKind(root, "picker");
		if (!picker) throw new Error("the plugin selector mounts no picker");
		const paint = (): string => paintNode(env, root, 80, 16).rows.map(stripEscapes).join("\n");
		const typeText = (text: string): void => {
			for (const ch of text) {
				const key = decodeKey(ch, KEY_CONTEXT);
				if (!key) throw new Error(`undecodable key ${ch}`);
				bubbleKey(pathTo([root], picker), key);
			}
		};

		expect(paint()).not.toContain("plugin-27");
		typeText("plugin-27");
		const filtered = paint();
		expect(filtered).toContain("plugin-27");
		expect(filtered).not.toContain("plugin-00");
		expect(filtered).toContain("> plugin-27");
		// The caret sits after the typed text: an inverse-video cell on the query row.
		const queryRow = paintNode(env, root, 80, 16).rows.find(row => stripEscapes(row).includes("> plugin-27"));
		expect(queryRow).toContain("\x1b[7m ");
	});

	test("a query that matches nothing paints the no-match copy in place of the generic empty copy", () => {
		const env = corpusEnvironment("dark");
		const root = createRoot(
			() =>
				(
					<PluginSelector
						marketplaceCount={1}
						plugins={plugins}
						installedIds={new Set()}
						callbacks={{ onSelect: () => {}, onCancel: () => {} }}
					/>
				) as UiNode,
		);
		const picker = findKind(root, "picker");
		if (!picker) throw new Error("the plugin selector mounts no picker");
		const paint = (): string => paintNode(env, root, 80, 16).rows.map(stripEscapes).join("\n");
		for (const ch of "nomatch-zzz") {
			const key = decodeKey(ch, KEY_CONTEXT);
			if (!key) throw new Error(`undecodable key ${ch}`);
			bubbleKey(pathTo([root], picker), key);
		}

		const frame = paint();
		expect(frame).toContain("> nomatch-zzz");
		expect(frame).toContain("No matching plugins");
		expect(frame).not.toContain("No items");
	});

	test("a Backspace that widens the match keeps the highlight on the plugin already selected", () => {
		const env = corpusEnvironment("dark");
		const root = createRoot(
			() =>
				(
					<PluginSelector
						marketplaceCount={1}
						plugins={plugins}
						installedIds={new Set()}
						callbacks={{ onSelect: () => {}, onCancel: () => {} }}
					/>
				) as UiNode,
		);
		const picker = findKind(root, "picker");
		if (!picker) throw new Error("the plugin selector mounts no picker");
		const paint = (): string => paintNode(env, root, 80, 40).rows.map(stripEscapes).join("\n");
		const press = (text: string): void => {
			const key = decodeKey(text, KEY_CONTEXT);
			if (!key) throw new Error(`undecodable key ${JSON.stringify(text)}`);
			bubbleKey(pathTo([root], picker), key);
		};

		for (const ch of "plugin-27") press(ch);
		expect(paint()).toContain("❯ plugin-27");
		press("\x7f");
		const widened = paint();
		expect(widened).toContain("plugin-20");
		expect(widened).toContain("❯ plugin-27");
		expect(widened).not.toContain("❯ plugin-20");
	});
});
