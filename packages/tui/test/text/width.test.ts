import { afterEach, describe, expect, it } from "bun:test";
import { visibleWidth as nativeVisibleWidth } from "@oh-my-pi/pi-natives";
import { normalizeRow } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { SgrState, stripEscapes, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import {
	align,
	padTo,
	pieces,
	replaceTabs,
	setJamoWidth,
	sliceCells,
	sliceColumns,
	TAB_WIDTH,
	truncate,
	truncateMiddle,
	truncateStart,
	visibleWidth,
	widthEpoch,
} from "@oh-my-pi/pi-tui/text/width";

const ESC = "\x1b";
const ST = "\x1b\\";
const BEL = "\x07";

afterEach(() => {
	setJamoWidth("platform");
});

describe("visibleWidth — parity with the native width engine", () => {
	it.each([
		["empty", ""],
		["styled", `${ESC}[38;2;1;2;3mx${ESC}[0m`],
		["OSC 8", `${ESC}]8;;u${BEL}t${ESC}]8;;${BEL}`],
		["mixed CJK", "abc中文def"],
		["Hangul", "안녕하세요ㅁㄴㅇㅂ\u3164"],
		["styled ZWJ", `${ESC}[31m👨‍👩‍👧‍👦${ESC}[0m`],
		["flag", "🇯🇵"],
		["VS16", "▶️"],
		["combining", "e\u0301"],
		["ambiguous", "§±×→①②③"],
		["halfwidth kana", "ｱｲｳ"],
		["Thai and Arabic", "สวัสดี مرحبا"],
		["OSC 66 and tabs", `\t${ESC}]66;s=3:w=4;X${ST}\t`],
		["APC", `x${ESC}_marker${BEL}y`],
		["tmux", `ab${ESC}Ptmux;${ESC}${ESC}_Ga=T,f=100;AAAA${ESC}${ESC}\\${ST}cd`],
		["keycap", "0\ufe0f\u20e3"],
		// #22037: `Bun.stringWidth` sums cluster code points; the native engine draws them narrower.
		["Indic conjuncts", "रक्षा স্ত্রী క్ష"],
		["Myanmar and Khmer clusters", "မြန်မာ ខ្មែរ"],
	] as const)("%s matches the native width", (_kind, input) => {
		expect(visibleWidth(input)).toBe(nativeVisibleWidth(input, TAB_WIDTH));
	});

	it("strips escapes, counts tabs and scales OSC 66 spans", () => {
		expect(visibleWidth(`${ESC}[31mhello${ESC}[0m`)).toBe(5);
		expect(visibleWidth("a\tb")).toBe(2 + TAB_WIDTH);
		expect(visibleWidth(`${ESC}]66;s=2;big${ST}`)).toBe(6);
		expect(visibleWidth(`${ESC}]66;w=5;Hi${BEL}`)).toBe(5);
		expect(visibleWidth(`${ESC}]66;s=3:w=4;X${ST}`)).toBe(12);
		expect(visibleWidth(`${ESC}]66;;abc${ST}`)).toBe(3);
	});

	it("measures APC payloads as zero cells (placeholder thumbnail rows)", () => {
		const cells = "\u{10eeee}\u0305\u030d".repeat(9);
		const line = `${ESC}_Ga=p,U=1,q=2,i=123,p=123,c=9,r=4${ST}${ESC}[38;2;1;2;3m${cells}${ESC}[39m`;
		expect(visibleWidth(line)).toBe(9);
	});

	it("matches the native width for malformed escapes after a styled prefix", () => {
		for (const suffix of [
			"\x1b",
			"\x1b[",
			"\x1b[31",
			"\x1b[2Ktail",
			"\x1b[38:2::255:0:0mred",
			"界",
			"\r\n",
			"\x7f",
		]) {
			const text = `\x1b[31mASCII\x1b[0m${suffix}`;
			expect(visibleWidth(text)).toBe(nativeVisibleWidth(text, TAB_WIDTH));
		}
		expect(visibleWidth("\x1b[31mASCII\x1b[0m\x1b_payload\x07")).toBe(5);
		expect(visibleWidth("\x1b[31mASCII\x1b[0m\x1b]66;s=2;Hi\x07")).toBe(9);
	});

	it("draws VS16 emoji presentation wide and bare text-presentation symbols narrow", () => {
		expect(visibleWidth("\u26a0\ufe0f")).toBe(2);
		expect(visibleWidth("\u26a0")).toBe(1);
		expect(visibleWidth("\u2705")).toBe(2);
	});
});

describe("Hangul Compatibility Jamo profile", () => {
	it("forces jamo narrow or wide and keeps syllables wide", () => {
		setJamoWidth(1);
		expect(visibleWidth("ㅁㄴㅇㅂ")).toBe(4);
		expect(visibleWidth("\u3164")).toBe(1);
		expect(visibleWidth("안녕")).toBe(4);
		setJamoWidth(2);
		expect(visibleWidth("ㅁㄴㅇㅂ")).toBe(8);
		expect(visibleWidth("\u3164")).toBe(0);
		expect(visibleWidth("ㅁ\u3164ㅁ")).toBe(4);
		expect(visibleWidth("안녕")).toBe(4);
		setJamoWidth("unicode");
		expect(visibleWidth("ㅁ")).toBe(2);
		expect(visibleWidth("\u3164")).toBe(0);
	});

	it("stays in parity with the native engine under every profile, slicing included", () => {
		const input = "ㅁㄴㅇㅂㅈ\u3164";
		for (const profile of [1, 2, "unicode", "platform"] as const) {
			setJamoWidth(profile);
			expect(visibleWidth(input)).toBe(nativeVisibleWidth(input, TAB_WIDTH));
		}
		setJamoWidth(2);
		expect(sliceCells("ㅁ".repeat(8), 0, 16)).toEqual({ text: "ㅁ".repeat(8), width: 16 });
		expect(truncate("ㅁ".repeat(20), 16, "")).toBe("ㅁ".repeat(8));
		setJamoWidth(1);
		expect(truncate("ㅁ".repeat(20), 8, "")).toBe("ㅁ".repeat(8));
	});

	it("bumps the width epoch only on a change", () => {
		const before = widthEpoch();
		expect(setJamoWidth("platform")).toBe(false);
		expect(widthEpoch()).toBe(before);
		expect(setJamoWidth(2)).toBe(true);
		expect(widthEpoch()).toBe(before + 1);
	});
});

describe("escape tokenizing", () => {
	it("treats a tmux-wrapped DCS and a kitty APC as one zero-width escape each", () => {
		const apc = `${ESC}_Ga=T,f=100;AAAA${ST}`;
		const tmux = `${ESC}Ptmux;${apc.replaceAll(ESC, ESC + ESC)}${ST}`;
		expect(tokens(`a${tmux}b${apc}c`).map(t => [t.text, t.escape])).toEqual([
			["a", false],
			[tmux, true],
			["b", false],
			[apc, true],
			["c", false],
		]);
		expect(pieces(`a${tmux}b`).map(p => [p.text, p.width])).toEqual([
			["a", 1],
			[tmux, 0],
			["b", 1],
		]);
		expect(visibleWidth(`a${tmux}b`)).toBe(2);
		expect(stripEscapes(`a${tmux}b${apc}c`)).toBe("abc");
	});

	it("keeps a tmux-wrapped image escape whole when slicing and truncating its row", () => {
		const tmux = `${ESC}Ptmux;${ESC}${ESC}_Ga=p,i=7${ESC}${ESC}\\${ST}`;
		const row = `ab${tmux}cdefgh`;
		expect(sliceCells(row, 1, 2).text).toBe(`b${tmux}c`);
		expect(truncate(row, 4)).toBe(`ab${tmux}c…`);
		expect(sliceColumns(row, 0, 3)).toBe(`ab${tmux}c`);
	});

	it("leaves incomplete escapes as text", () => {
		expect(tokens("a\x1b[31").every(t => !t.escape)).toBe(true);
		expect(tokens("a\x1b]8;;x").every(t => !t.escape)).toBe(true);
	});
});

describe("slicing", () => {
	it("slices visible columns while keeping the styles open at the start", () => {
		const result = sliceCells("\x1b[31mhello\x1b[0m world", 1, 4);
		expect(result.text.startsWith("\x1b[31mello")).toBe(true);
		expect(result.width).toBe(4);
		expect(sliceColumns("\x1b[31mhello world", 0, 3)).toBe("\x1b[31mhel\x1b[0m");
		expect(sliceColumns("plain text", 2, 6)).toBe("ain ");
	});

	it("does not reopen a style closed right before the slice start", () => {
		const row = "ab \x1b[4m\x1b[38;2;1;2;3mx\x1b[39m\x1b[24m   ";
		const slice = sliceColumns(row, 4, 8);
		expect(stripEscapes(slice)).toBe("   ");
		expect(new SgrState().feed(slice).plain).toBe(true);
		expect(sliceCells("\x1b[1mab\x1b[22mcd", 2, 2).text).toBe("\x1b[1m\x1b[22mcd");
	});

	it("drops a wide grapheme straddling the edge when strict", () => {
		expect(sliceCells("日本語", 1, 3)).toEqual({ text: "本", width: 2 });
	});

	it("slices OSC 66 spans atomically", () => {
		const osc66 = "\x1b]66;s=2;Hi\x1b\\";
		expect(sliceCells(`A${osc66}Z`, 1, 4)).toEqual({ text: osc66, width: 4 });
		expect(sliceCells(osc66, 0, 2)).toEqual({ text: "H", width: 1 });
	});
});

describe("truncate", () => {
	it("returns fitting text unchanged, literal ellipses included", () => {
		expect(truncate("界", 2)).toBe("界");
		const text = "\x1b[41mfoo\x1b[0m…bar";
		expect(truncate(text, 80)).toBe(text);
		expect(truncate(text, 12, "…", true)).toBe(`${text}     `);
	});

	it("cuts styled text, resetting before the ellipsis", () => {
		const result = truncate("\x1b[31mhello world\x1b[0m", 6);
		expect(result).toBe("\x1b[31mhello\x1b[0m…");
		expect(visibleWidth(result)).toBe(6);
		expect(truncate("hello", 1, "...")).toBe(".");
		expect(truncate("hello", 0)).toBe("");
	});

	it("omits the ellipsis with an empty one and still resets", () => {
		expect(truncate("\x1b[31mhello world", 5, "")).toBe("\x1b[31mhello\x1b[0m");
	});

	it("accepts a custom ellipsis", () => {
		expect(truncate("hello world", 7, "~>")).toBe("hello~>");
		expect(truncate("hello world", 8, "~>", true)).toBe("hello ~>");
		expect(truncate("hi", 4, "~>", true)).toBe("hi  ");
	});

	it("keeps the row background under the ellipsis and padding", () => {
		expect(truncate(`\x1b[41m${"界".repeat(7)}`, 12, "…", true)).toContain("\x1b[0m\x1b[41m… \x1b[49m");
		expect(truncate(`\x1b[41m${"界".repeat(8)}`, 14, "...", true)).toContain("\x1b[0m\x1b[41m... \x1b[49m");
		expect(truncate(`\x1b[41m${"界".repeat(6)}`, 11, "", true)).toContain("\x1b[0m\x1b[41m \x1b[49m");
		for (const [open, expected] of [
			["\x1b[1;48;5;236m", "\x1b[48;5;236m"],
			["\x1b[0;41m", "\x1b[41m"],
			["\x1b[31;44m", "\x1b[44m"],
			["\x1b[38;2;1;2;3;48;2;4;5;6m", "\x1b[48;2;4;5;6m"],
		] as const) {
			expect(truncate(`${open}${"A".repeat(20)}`, 8)).toContain(`\x1b[0m${expected}…`);
		}
		for (const reset of ["\x1b[m", "\x1b[22;49m"]) {
			expect(truncate(`\x1b[41mAAAA${reset}${"B".repeat(20)}`, 8)).not.toContain("\x1b[41m…");
		}
	});

	it("truncates OSC 66 spans by their declared width", () => {
		const osc66 = "\x1b]66;s=2;Hi\x1b\\";
		expect(truncate(osc66, 4)).toBe(osc66);
		const partial = truncate(osc66, 3);
		expect(partial.includes("\x1b]")).toBe(false);
		expect(visibleWidth(partial)).toBe(3);
		const huge = truncate("\x1b]66;w=99;a\x1b\\", 40);
		expect(visibleWidth(huge)).toBeLessThanOrEqual(40);
	});

	it("keeps the end with truncateStart", () => {
		expect(truncateStart("src/components/button.tsx", 12)).toBe("…/button.tsx");
		// A wide grapheme straddling the cut is dropped, never split.
		expect(truncateStart("日本語テキスト", 6)).toBe("…スト");
	});

	it("keeps both ends with truncateMiddle, the end taking the odd cell", () => {
		expect(truncateMiddle("abcdefghij", 7)).toBe("abc…hij");
		expect(truncateMiddle("abcdefghij", 6)).toBe("ab…hij");
		expect(truncateMiddle("abc", 1)).toBe("…");
		expect(truncateMiddle("abc", 0)).toBe("");
		expect(truncateMiddle("\x1b[31mabcdefghij", 5)).toBe("\x1b[31mab\x1b[0m…\x1b[31mij");
	});
});

describe.each([
	["BEL", BEL],
	["ST", ST],
])("hyperlink state across a cut (%s-terminated)", (_name, terminator) => {
	const open = `\x1b]8;;https://example.com/a${terminator}`;
	const close = `\x1b]8;;${terminator}`;
	const wide = "界".repeat(7);
	/** Per cell of `row` and of the column drawn after it: `L` opens the link, `.` does not. */
	const links = (row: string) =>
		cellRow(`${row}|`)
			.map(cell => (cell.link ? "L" : "."))
			.join("");
	const backgrounds = (row: string) => cellRow(`${row}|`).map(cell => cell.bg);

	// Each width leaves one fill cell where the next wide character does not fit.
	it.each([
		["…", 12, "LLLLLLLLLL..."],
		["...", 12, "LLLLLLLL....."],
		["", 11, "LLLLLLLLLL.."],
		["~>", 13, "LLLLLLLLLL...."],
	])("links the kept text but not the ellipsis %j or the fill", (ellipsis, width, expected) => {
		const cut = truncate(`${open}${wide}${close}`, width, ellipsis, true);
		expect(visibleWidth(cut)).toBe(width);
		expect(links(cut)).toBe(expected);
	});

	it.each([
		["…", 12],
		["...", 12],
		["", 11],
	])("keeps the row background through the ellipsis %j and the fill of a cut link", (ellipsis, width) => {
		for (const text of [`\x1b[41m${open}${wide}${close}`, `${open}\x1b[41m${wide}\x1b[49m${close}`]) {
			const cut = truncate(text, width, ellipsis, true);
			expect(backgrounds(cut)).toEqual([...Array<string>(width).fill("p1"), ""]);
			expect(links(cut).slice(width - ellipsis.length - 1)).toMatch(/^\.+$/);
		}
	});

	it("keeps spaces the label itself ends in linked", () => {
		expect(links(truncate(`${open}ab  ${wide}${close}`, 6, "…", true))).toBe("LLLL...");
	});

	it("leaves text without a link, or after a link that closed, unlinked", () => {
		expect(links(truncate(`\x1b[41m${wide}`, 12, "…", true))).toBe(".............");
		expect(links(truncate(`${open}界${close}${wide}`, 12, "…", true))).toBe("LL...........");
	});

	it("closes the head before a middle ellipsis and the tail at the row end", () => {
		// A style change inside the link keeps the slicer from reaching the link's own closer.
		const label = "abcd\x1b[1mefgh\x1b[22mijkl";
		expect(links(truncateMiddle(`${open}${label}${close}mnop`, 8))).toBe("LLL......");
		expect(links(truncateMiddle(`${open}${label}`, 8))).toBe("LLL.LLLL.");
		expect(links(truncateStart(`${open}${label}`, 8))).toBe(".LLLLLLL.");
	});

	it("ignores a closer inside a tmux passthrough", () => {
		const payload = "\x1bPtmux;\x1b\x1b]8;;\x07\x1b\\";
		expect(truncate(`${open}ab${payload}cdefgh${close}`, 5)).toBe(`${open}ab${payload}cd\x1b]8;;\x1b\\…`);
	});

	it("does not close a link the row already closed again when normalizing", () => {
		expect(normalizeRow(`${open}ab${close}cdefghijkl`, 6)).toBe(`${open}ab${close}cdef`);
		expect(links(normalizeRow(`${open}abcdefghijkl${close}`, 6))).toBe("LLLLLL.");
	});
});

describe("padding", () => {
	it("pads or cuts to an exact width", () => {
		expect(padTo("ab", 4)).toBe("ab  ");
		expect(padTo("abcdef", 4)).toBe("abcd");
		expect(visibleWidth(padTo("日本語", 5))).toBe(5);
	});

	it("aligns within a field", () => {
		expect(align("ab", 6, "left")).toBe("ab    ");
		expect(align("ab", 6, "right")).toBe("    ab");
		expect(align("ab", 7, "center")).toBe("  ab   ");
		expect(align("abcdefgh", 4, "center")).toBe("abc…");
	});

	it("replaces tabs with the tab width", () => {
		expect(replaceTabs("a\tb")).toBe(`a${" ".repeat(TAB_WIDTH)}b`);
	});
});
