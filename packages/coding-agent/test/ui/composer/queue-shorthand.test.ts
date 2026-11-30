/**
 * The yield-queue shorthand in the composer: the terminal's `Queueing` header
 * line, the list markers' accent, and Tern's inline prefix.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { Composer } from "../../../src/ui/composer";
import { attachQueueShorthand } from "../../../src/ui/composer/queue-shorthand";
import { inTerminal, useTruecolorTheme } from "../../helpers/tcodingagen30-composer";

useTruecolorTheme();
afterEach(() => setNativeRenderingForTest(false));

function shorthand(text?: string): Composer {
	const composer = new Composer({ text });
	attachQueueShorthand(composer, () => "➤");
	return composer;
}

/** The decorations the field describes to a Tern terminal. */
function nativeDecor(composer: Composer): unknown {
	const props = composer.field.props();
	return "decor" in props ? props.decor : undefined;
}

describe("queue shorthand in the terminal", () => {
	test.each(["->", "=>"])(
		"a completed %s opens the body beneath a Queueing header a backspace cannot remove",
		prefix =>
			inTerminal(mount => {
				const composer = shorthand();
				const term = mount(composer);
				term.type(prefix);
				expect(composer.text()).toBe(`${prefix}\n`);
				expect(composer.cursor()).toBe(3);
				term.press("backspace");
				expect(composer.text()).toBe(`${prefix}\n`);
				term.type("ship it");
				expect(term.screen().join("\n")).toContain("Queueing ➤");
				expect(term.screen().join("\n")).not.toContain(prefix);
			}),
	);

	test("the prefix shows as typed while the caret is on it", () =>
		inTerminal(mount => {
			const composer = shorthand("=>\nship it");
			const term = mount(composer);
			composer.setCursor(1);
			term.render();
			expect(term.screen().join("\n")).toContain("=>");
			expect(term.screen().join("\n")).not.toContain("Queueing");
		}));

	test("accents the markers of a sequential list body, not of nested lines", () =>
		inTerminal(() => {
			const composer = shorthand("=>\n1. first\n   1. nested\n2. second");
			expect(nativeDecor(composer)).toEqual([
				{ from: 0, to: 2, s: "dim" },
				{ from: 3, to: 5, s: "accent" },
				{ from: 25, to: 27, s: "accent" },
			]);
			composer.setText("=>\n1. first\n3. third");
			expect(nativeDecor(composer)).toEqual([{ from: 0, to: 2, s: "dim" }]);
		}));
});

test("in Tern the body continues on the prefix's line, the prefix dimmed", () => {
	setNativeRenderingForTest(true);
	return inTerminal(mount => {
		const composer = shorthand();
		mount(composer).type("-> add");
		expect(composer.text()).toBe("-> add");
		expect(composer.cursor()).toBe(6);
		expect(nativeDecor(composer)).toEqual([{ from: 0, to: 2, s: "dim" }]);
	});
});
