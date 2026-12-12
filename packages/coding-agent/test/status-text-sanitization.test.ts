import { expect, it } from "bun:test";
import {
	sanitizeHookStatusText,
	sanitizeInlineStatusText,
	sanitizeStatusText,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/shared";

const ESCAPE_FIXTURE =
	"prefix " +
	"\x1b]8;;https://example.com\x07link\x1b]8;;\x07" +
	" " +
	"\x1bPhidden-dcs\x1b\\" +
	"\x1b^hidden-pm\x1b\\" +
	"\x1b_hidden-apc\x1b\\" +
	"\x9b31mred\x9b0m" +
	" suffix";

it("strips OSC, DCS, PM, APC, and 8-bit CSI", () => {
	expect(sanitizeStatusText(ESCAPE_FIXTURE)).toBe("prefix link red suffix");
});

it.each([
	["closes styling", "\x1b[32mgreen\x1b[39m", "\x1b[32mgreen\x1b[39m\x1b[0m"],
	[
		"drops 7-bit payloads",
		"\x1b[1m\x1b]8;;https://example.com\x07link\x1b]8;;\x07 \x1b[2J\x1b[Hx\x9b31my\x1bPdcs\x1b\\\x1b[22m",
		"\x1b[1mlink xy\x1b[22m\x1b[0m",
	],
	[
		"drops 8-bit payloads",
		"\x1b[1m\x9d8;;https://example.com\x9cdocs\x9d8;;\x9c\x1b[22m \x1b[31mfoo\x9b2Jbar\x90dcs\x9c\x1b[39m",
		"\x1b[1mdocs\x1b[22m \x1b[31mfoobar\x1b[39m\x1b[0m",
	],
	[
		"trims visible whitespace",
		"\x1b[31m  a \x1b[39m \x1b[32m b  \x1b[39m",
		"\x1b[31ma \x1b[39m\x1b[32mb\x1b[39m\x1b[0m",
	],
	[
		"trims Unicode edges",
		"\x1b[31m\u00a0 a  \u3000 \x1b[39m  b\u00a0\x1b[0m",
		"\x1b[31ma \u3000 \x1b[39mb\x1b[0m\x1b[0m",
	],
	["never fuses surrogates across escapes", "\x1b[31ma\ud83d\x1b]8;;http://x\x07\ude00b", "\x1b[31mab\x1b[0m"],
	["drops a lone low surrogate", "\x1b[31ma\x1b \udc00b", "\x1b[31ma\x1b[0m"],
	["discards whitespace-only styled input", "\x1b[31m\u00a0\u3000\x1b[0m", ""],
	["discards styling-only input", "\x1b[31m\x1b[0m", ""],
	["accepts empty input", "", ""],
	[
		"retains 256-colour SGR and interior resets",
		"\x1b[38;5;196m⠠\x1b[38;5;208m⠄\x1b[0m \x1b[2mlevel: \x1b[22mFULL",
		"\x1b[38;5;196m⠠\x1b[38;5;208m⠄\x1b[0m \x1b[2mlevel: \x1b[22mFULL\x1b[0m",
	],
] as const)("hook status %s", (_name, input, expected) => {
	expect(sanitizeHookStatusText(input)).toBe(expected);
});

const fg = "\x1b[38;5;99m";
it.each([
	["foreground reset", "\x1b[33mwarn\x1b[0m", "\x1b[33mwarn\x1b[39m", undefined],
	["bold and foreground reset", "\x1b[1;31mfail\x1b[0m", "\x1b[1;31mfail\x1b[22;39m", undefined],
	["reset mixed with foreground", "\x1b[2mdim \x1b[0;32mok", "\x1b[2mdim \x1b[22;32mok\x1b[39m", undefined],
	["inherited foreground after SGR 0", "a \x1b[33mb\x1b[0m c", `a \x1b[33mb\x1b[39m${fg} c`, { fg }],
	["inherited foreground after SGR 39", "a \x1b[33mb\x1b[39m c", `a \x1b[33mb\x1b[39m${fg} c`, { fg }],
	["inherited foreground at the end", "\x1b[33ma\x1b[0;31mb", `\x1b[33ma\x1b[39;31mb\x1b[39m${fg}`, { fg }],
	["no own foreground to reset", "\x1b[1mb\x1b[0m c", "\x1b[1mb\x1b[22m c", { fg }],
	["inherited faint after bold", "\x1b[1mb\x1b[0m c", "\x1b[1mb\x1b[22m\x1b[2m c", { faint: true }],
	["inherited faint after dim", "\x1b[2mb\x1b[22m c", "\x1b[2mb\x1b[22m\x1b[2m c", { faint: true }],
	["inherited faint untouched by italics", "\x1b[3mb\x1b[0m c", "\x1b[3mb\x1b[23m c", { faint: true }],
	[
		"background removed without leaking a reset",
		"\x1b[41;48;5;196;38;5;10mok\x1b[49m \x1b[48;2;1;2;3;104;7mx\x1b[0m",
		"\x1b[38;5;10mok \x1b[7mx\x1b[27;39m",
		undefined,
	],
	[
		"256-colour, truecolor and colon-form foregrounds",
		"\x1b[38;5;208ma\x1b[38;2;1;2;3mb\x1b[38:2::4:5:6mc",
		"\x1b[38;5;208ma\x1b[38;2;1;2;3mb\x1b[38:2::4:5:6mc\x1b[39m",
		undefined,
	],
	["invalid extended colour", "\x1b[38;9;31mx", "x", undefined],
	["truncated extended colour", "\x1b[38;5mx", "x", undefined],
	[
		"unsafe sequences in styled content",
		"\x1b[33m\x1b]8;;https://example.com\x07docs\x1b]8;;\x07\x1b[2J\x9b31m\x1bPdcs\x1b\\\x1b[0m",
		"\x1b[33mdocs\x1b[39m",
		undefined,
	],
	["only background styling", "\x1b[41m  plain  \x1b[49m", "plain", undefined],
] as const)("inline status: %s", (_name, input, expected, style) => {
	expect(sanitizeInlineStatusText(input, style)).toBe(expected);
});

it("both style-aware sanitizers agree with plain text when there is no styling to keep", () => {
	for (const input of [ESCAPE_FIXTURE, "  a\tb\r\nc  "]) {
		expect(sanitizeHookStatusText(input)).toBe(sanitizeStatusText(input));
		expect(sanitizeInlineStatusText(input)).toBe(sanitizeStatusText(input));
	}
});
