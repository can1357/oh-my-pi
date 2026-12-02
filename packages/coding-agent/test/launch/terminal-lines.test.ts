import { describe, expect, it } from "bun:test";
import { TerminalLines } from "../../src/launch/terminal-lines";

function feed(...chunks: string[]): { ended: string; current: string } {
	const lines = new TerminalLines();
	let ended = "";
	for (const chunk of chunks) ended += lines.write(chunk);
	return { ended, current: lines.current };
}

describe("TerminalLines", () => {
	it("ends a line redrawn with carriage returns once, in its last state", () => {
		expect(feed("build 10%\rbuild 60%\rbuild 100%\r\nnext\n").ended).toBe("build 100%\nnext\n");
	});

	it("keeps what a shorter redraw leaves unerased, as a terminal does, and drops what erase-in-line clears", () => {
		expect(feed("progress 10%\rDONE\n").ended).toBe("DONEress 10%\n");
		expect(feed("progress 10%\rDONE\x1b[K\n").ended).toBe("DONE\n");
		expect(feed("progress 10%\x1b[2K\x1b[1Gok\n").ended).toBe("ok\n");
	});

	it("applies backspace, cursor-column moves, and character insert, delete, and erase", () => {
		expect(feed("abc\b\bX\n").ended).toBe("aXc\n");
		expect(feed("abcdef\x1b[3GZ\x1b[2CX\n").ended).toBe("abZdeX\n");
		expect(feed("abcdef\r\x1b[2C\x1b[2P\n").ended).toBe("abef\n");
		expect(feed("abcdef\r\x1b[3C\x1b[2@XY\n").ended).toBe("abcXYdef\n");
		expect(feed("abcdef\r\x1b[1C\x1b[2X\n").ended).toBe("a  def\n");
	});

	it("drops colors, hyperlinks, and mode switches without touching the text", () => {
		const input = "\x1b[?25l\x1b]8;;https://example.com\x07link\x1b]8;;\x1b\\ is \x1b[1;31mred\x1b[0m\x1b(B\n";
		expect(feed(input).ended).toBe("link is red\n");
	});

	it("resumes an escape sequence split across writes", () => {
		expect(feed("abc\x1b[", "1", "Gx\n").ended).toBe("xbc\n");
		expect(feed("a\x1b]0;tit", "le\x07b\n").ended).toBe("ab\n");
	});

	it("reports the line in progress without ending it", () => {
		const result = feed("done\nsaving 40%\rsaving 80%");
		expect(result).toEqual({ ended: "done\n", current: "saving 80%" });
	});

	it("lets a control character abort an unfinished sequence and take effect", () => {
		expect(feed("a\x1b[12\nb\n").ended).toBe("a\nb\n");
	});

	it("resumes output after an unterminated control string instead of swallowing the rest", () => {
		expect(feed(`\x1b]${"x".repeat(5_000)}after\nnext\n`).ended).toEndWith("after\nnext\n");
	});
});
