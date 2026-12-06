import { expect, test } from "bun:test";

import { pillChipsLine } from "../../../../src/ui/styles/panels/ask-dialog";
import type { AskPill } from "../../../../src/ui/overlays/panels/ask-dialog";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

// Minimal theme stub: bg wraps with [bg:...], fg with [fg:...]. Only the
// span wrappers the folded-chips line uses are faked; the render path never
// touches the terminal here, so the rest of the contract is unused.
const theme = {
	bg: (name: string, text: string) => `[bg:${name}]${text}[/bg]`,
	fg: (name: string, text: string) => `[fg:${name}]${text}[/fg]`,
} as unknown as Theme;

const pills = (chosen: boolean[]): AskPill[] =>
	chosen.map(c => ({ label: c ? "In person" : "Online, live", chosen: c, act: "pick" }));

test("folded chips: picked chip uses selectedBg, unpicked chips carry no bg fill", () => {
	const line = pillChipsLine(theme, pills([false, true, false]), undefined);
	// picked chip: selectedBg fill, success fg
	expect(line).toMatch(/\[bg:selectedBg\]\[fg:success\] ✓ In person/);
	// no toolSuccessBg anywhere
	expect(line).not.toContain("toolSuccessBg");
	// unpicked chip: dim fg, no bg fill
	expect(line).toMatch(/\[fg:dim\] Online, live/);
	// exactly one bg fill (the picked chip)
	expect(line.match(/\[bg:/g)?.length).toBe(1);
});

test("overflow chip is dim fg with no bg fill", () => {
	const line = pillChipsLine(theme, pills([true, false, false, false, false]), undefined);
	expect(line).toMatch(/\+1/);
	// the overflow chip's own segment is plain dim fg
	expect(line).toMatch(/\[fg:dim\] \+1 \[\/fg\]/);
	// and it sits after the picked chip's bg fill has closed (no bg wrap over it)
	const bgClose = line.lastIndexOf("[/bg]");
	const overflow = line.indexOf("[fg:dim] +1");
	expect(bgClose === -1 || bgClose < overflow).toBe(true);
});
