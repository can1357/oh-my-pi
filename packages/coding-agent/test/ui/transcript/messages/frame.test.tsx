/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { SpokenTurnBlock } from "../../../../src/ui/transcript/messages/frame";
import { single } from "./harness";

test("wrapped user speech is left-aligned inside a right-aligned bubble", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const block = single(<SpokenTurnBlock text={"Hello\nA long utterance needs to wrap."} />);
	const rows = paintNode(env, block, 22).rows;
	const text = rows.map(stripEscapes);
	expect(text.map(row => row.trim())).toEqual(["Hello", "A long utterance", "needs to wrap."]);
	expect(new Set(text.map(row => row.search(/\S/))).size).toBe(1);
	expect(rows.map(visibleWidth)).toEqual([21, 21, 21]);
	const theme = env.theme();
	const [ink] = theme.style("customMessageLabel em", "Hello").split("Hello");
	const [fill] = theme.bg("userMessageBg", "text").split("text");
	expect(rows[0]).toContain(`${ink}Hello`);
	for (const row of rows) expect(row).toContain(fill);
});
