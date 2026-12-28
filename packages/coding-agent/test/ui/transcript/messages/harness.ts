import { isUiNode, type JSXNode, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import "../../../../src/ui/styles/figures";
import "../../../../src/ui/styles/messages";

/** Kitty capabilities for graphics-capable terminal tests (8×16 px cells). */
export const KITTY: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: false,
	images: "kitty",
	kittyKeyboard: true,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: { w: 8, h: 16 },
	cellAspect: null,
	multiplexer: null,
	textSizing: false,
	tsp: false,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
	glyphs: false,
};

/** The single node a component renders. */
export function single(node: JSXNode): UiNode {
	if (isUiNode(node)) return node;
	throw new Error("expected the component to render one node");
}
