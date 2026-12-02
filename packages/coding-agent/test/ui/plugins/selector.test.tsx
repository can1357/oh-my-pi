/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import { type PluginItem, PluginSelector } from "../../../src/ui/overlays/plugins/selector";
import { mountOverlay } from "../../helpers/overlay-terminal";

const plugins: PluginItem[] = [
	...Array.from({ length: 24 }, (_, i) => ({ plugin: { name: `plugin-${i}` }, marketplace: "demo" })),
	{ plugin: { name: "zebra" }, marketplace: "demo" },
];

test("typing in the marketplace finds an off-screen plugin and confirms only a matching row", () => {
	const onSelect = vi.fn();
	const term = mountOverlay(() => (
		<PluginSelector
			marketplaceCount={1}
			plugins={plugins}
			installedIds={new Set()}
			callbacks={{ onSelect, onCancel: () => {} }}
		/>
	));
	const screen = (): string => term.screen().join("\n");
	try {
		expect(screen()).not.toContain("zebra");
		term.type("zebra");
		expect(screen()).toContain("Search: zebra");
		expect(screen()).toContain("❯ zebra");
		expect(screen()).not.toContain("plugin-0");

		term.type(" q");
		expect(screen()).toContain("No matching plugins");
		term.press("enter");
		expect(onSelect).not.toHaveBeenCalled();

		term.press("backspace");
		term.press("enter");
		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledWith("zebra", "demo", undefined);
	} finally {
		term.dispose();
	}
});
