/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, test } from "bun:test";
import { actionHint, keyCaps } from "@oh-my-pi/pi-tui/term/painters/picker";
import type { UiNode } from "../../src";
import { renderBlock } from "../../src/term/render";
import { setKeyHintPlatform } from "../../src/theme/keys";
import { loadThemeSync } from "../../src/theme/loader";

afterEach(() => setKeyHintPlatform(undefined));

test("picker footer preserves alternative keys and keeps modifier chords together", () => {
	setKeyHintPlatform("linux");
	const picker = (
		<picker
			title="Choose model"
			items={[{ id: "a", label: "A" }]}
			actions={[
				{ id: "choose", label: "Choose", keys: ["left", "right"] },
				{ id: "open", label: "Open", keys: ["alt", "enter"] },
				{ id: "move", label: "Move", keys: ["ctrl+up", "ctrl+down"] },
			]}
		/>
	) as UiNode;
	const { rows } = renderBlock(picker, 100, { theme: loadThemeSync("dark", { symbolPreset: "ascii" }), height: 20 });
	expect(Bun.stripANSI(rows.join("\n"))).toContain("Left/Right choose · Alt+Enter open · Ctrl+Up/Ctrl+Down move");
});

test("legacy picker helpers keep compact Unicode keycaps and ignore extra JS arguments", () => {
	const actions = [{ id: "choose", label: "Choose", keys: ["left", "right"] }];
	expect(keyCaps(["ctrl", "p"])).toBe("⌃P");
	expect(actionHint(actions)).toBe("←→ choose");
	expect(Reflect.apply(keyCaps, undefined, [["ctrl", "p"], {}])).toBe("⌃P");
	expect(Reflect.apply(actionHint, undefined, [actions, {}])).toBe("←→ choose");
});
