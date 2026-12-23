/** @jsxImportSource @oh-my-pi/pi-tui */
/** The /marketplace Plugins picker takes typed characters into its search and filters the list (issue #21395). */
import { afterEach, describe, expect, test } from "bun:test";
import { createRoot, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { type PluginItem, type PluginSelectorCallbacks, PluginSelector } from "../../../src/ui/overlays/plugins/selector";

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

/**
 * Mounts the picker over `plugins` and returns its paint and key helpers. A key goes to the `onKey` handlers
 * first, then to the focused picker's widget, as the terminal backend delivers it.
 */
function mount(callbacks: PluginSelectorCallbacks = { onSelect: () => {}, onCancel: () => {} }, rows = 16) {
	const env = corpusEnvironment("dark");
	const root = createRoot(
		() =>
			(
				<PluginSelector marketplaceCount={1} plugins={plugins} installedIds={new Set()} callbacks={callbacks} />
			) as UiNode,
	);
	const picker = findKind(root, "picker");
	if (!picker) throw new Error("the plugin selector mounts no picker");
	const press = (text: string): void => {
		const key = decodeKey(text, KEY_CONTEXT);
		if (!key) throw new Error(`undecodable key ${JSON.stringify(text)}`);
		const path = pathTo([root], picker);
		if (bubbleKey(path, key)) return;
		widgetFor(picker)?.key?.(picker, key, widgetContext(path, { focus: () => {}, pageRows: rows }));
	};
	const rawRows = (): readonly string[] => paintNode(env, root, 80, rows).rows;
	const paint = (): string => rawRows().map(stripEscapes).join("\n");
	const typeText = (text: string): void => {
		for (const ch of text) press(ch);
	};
	return { paint, rawRows, typeText, press };
}

describe("/marketplace plugin picker search", () => {
	afterEach(() => setKeybindings(KeybindingsManager.inMemory()));

	test("typing a plugin name that is off the visible page filters the list to it", () => {
		const { paint, rawRows, typeText } = mount();
		expect(paint()).not.toContain("plugin-27");
		typeText("plugin-27");
		const filtered = paint();
		expect(filtered).toContain("plugin-27");
		expect(filtered).not.toContain("plugin-00");
		expect(filtered).toContain("> plugin-27");
		// The caret sits after the typed text: an inverse-video cell on the query row.
		const queryRow = rawRows().find(row => stripEscapes(row).includes("> plugin-27"));
		expect(queryRow).toContain("\x1b[7m ");
	});

	test("Enter installs the plugin that the typed name filtered to, below the first page", () => {
		const picked: unknown[][] = [];
		const { typeText, press } = mount({
			onSelect: (...args) => picked.push(args),
			onCancel: () => {},
		});
		typeText("plugin-27");
		press("\r");
		expect(picked).toEqual([["plugin-27", "omp", undefined]]);
	});

	test("a query that matches nothing paints the no-match copy in place of the generic empty copy", () => {
		const { paint, typeText } = mount();
		typeText("nomatch-zzz");
		const frame = paint();
		expect(frame).toContain("> nomatch-zzz");
		expect(frame).toContain("No matching plugins");
		expect(frame).not.toContain("No items");
	});

	test("a Backspace that widens the match keeps the highlight on the plugin already selected", () => {
		const { paint, press, typeText } = mount({ onSelect: () => {}, onCancel: () => {} }, 40);
		typeText("plugin-27");
		expect(paint()).toContain("❯ plugin-27");
		press("\x7f");
		const widened = paint();
		expect(widened).toContain("plugin-20");
		expect(widened).toContain("❯ plugin-27");
		expect(widened).not.toContain("❯ plugin-20");
	});

	test("a rebound cancel key closes the picker instead of landing in the query", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "q" }));
		let cancels = 0;
		const { paint, press } = mount({ onSelect: () => {}, onCancel: () => (cancels += 1) });
		press("q");
		expect(cancels).toBe(1);
		expect(paint()).not.toContain("> q");
	});

	test("a rebound confirm key picks the highlighted plugin instead of landing in the query", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.confirm": "q" }));
		const picked: unknown[][] = [];
		const { paint, press, typeText } = mount({
			onSelect: (...args) => picked.push(args),
			onCancel: () => {},
		});
		typeText("plugin-27");
		press("q");
		expect(picked).toEqual([["plugin-27", "omp", undefined]]);
		expect(paint()).not.toContain("plugin-27q");
	});

	test("a navigation key rebound to a letter is typed into the query", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.up": "k" }));
		const { paint, typeText } = mount();
		typeText("k");
		expect(paint()).toContain("> k");
	});
});
