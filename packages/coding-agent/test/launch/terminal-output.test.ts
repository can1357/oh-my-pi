import { describe, expect, it } from "bun:test";
import { TerminalReplay } from "../../src/launch/terminal-output";

const RESET = "\x1b[0m";

interface TerminalCase {
	name: string;
	input: string;
	expected: string[];
}

const cases: TerminalCase[] = [
	{
		name: "overwrites the current row after carriage return",
		input: "progress 10%\rDONE",
		expected: [`${RESET}DONEress 10%`],
	},
	{
		name: "honors absolute and relative horizontal cursor movement",
		input: "abcdef\x1b[3GZ\x1b[2CX",
		expected: [`${RESET}abZdeX`],
	},
	{
		name: "honors absolute and relative vertical cursor movement",
		input: "one\r\ntwo\r\nthree\x1b[2A\x1b[1GONE\x1b[1B\x1b[2D]",
		expected: [`${RESET}ONE`, `${RESET}t]o`, `${RESET}three`],
	},
	{
		name: "honors absolute cursor positioning",
		input: "abc\r\ndef\x1b[1;2HZ",
		expected: [`${RESET}aZc`, `${RESET}def`],
	},
	{
		name: "erases from the cursor through the row",
		input: "abcdef\r\x1b[3C\x1b[K",
		expected: [`${RESET}abc`],
	},
	{
		name: "inserts characters without losing shifted content",
		input: "abcdef\r\x1b[3C\x1b[2@XY",
		expected: [`${RESET}abcXYdef`],
	},
	{
		name: "deletes characters and closes the gap",
		input: "abcdef\r\x1b[2C\x1b[2P",
		expected: [`${RESET}abef`],
	},
	{
		name: "inserts a terminal row",
		input: "one\r\ntwo\r\nthree\x1b[2;1H\x1b[Linserted",
		expected: [`${RESET}one`, `${RESET}inserted`, `${RESET}two`, `${RESET}three`],
	},
	{
		name: "deletes a terminal row",
		input: "one\r\ntwo\r\nthree\x1b[2;1H\x1b[M",
		expected: [`${RESET}one`, `${RESET}three`],
	},
	{
		name: "wraps at the fixed 120-column PTY width",
		input: `${"a".repeat(120)}b`,
		expected: [`${RESET}${"a".repeat(120)}`, `${RESET}b`],
	},
	{
		name: "preserves wide and combining characters",
		input: "A界e\u0301B",
		expected: [`${RESET}A界e\u0301B`],
	},
	{
		name: "canonicalizes color, reset, and text decorations",
		input: "\x1b[1;2;3;4;7;9;53;38;2;1;2;3;48;5;17mX\x1b[0mY",
		expected: [`${RESET}\x1b[1;2;3;4;7;9;53;38;2;1;2;3;48;5;17mX${RESET}Y`],
	},
	{
		name: "restores the normal buffer after alternate-buffer output",
		input: "main\x1b[?1049hALT\x1b[?1049l",
		expected: [`${RESET}main`],
	},
	{
		name: "keeps internal blank rows while trimming blank rows and spaces at the end",
		input: "alpha   \r\n\r\nomega   \r\n\r\n",
		expected: [`${RESET}alpha`, "", `${RESET}omega`],
	},
];

function replay(input: string, options: { pty?: boolean; head?: boolean; rows?: number } = {}) {
	const replay = new TerminalReplay({
		pty: options.pty ?? true,
		head: options.head ?? false,
		lines: Infinity,
		rows: options.rows ?? 100,
	});
	replay.write(input);
	return replay.read();
}

describe("TerminalReplay", () => {
	for (const testCase of cases) {
		it(`styled rows: ${testCase.name}`, () => {
			expect(replay(testCase.input).rows).toEqual(testCase.expected);
		});
	}

	it("returns no lines or rows for empty output", () => {
		expect(replay("")).toEqual({ lines: [], rows: [] });
	});

	it("reads a line redrawn in place once, in its last state, without escape sequences", () => {
		const input =
			"start\r\n\x1b[32m⠋\x1b[0m building 10%\r\x1b[2K\x1b[32m⠙\x1b[0m building 60%\r\x1b[K✓ built\r\nend\r\n";
		expect(replay(input).lines).toEqual(["start", "✓ built", "end"]);
	});

	it("reads frames redrawn with cursor-up moves as the final frame only", () => {
		const frame = (status: string) => `task a: ${status}\r\ntask b: ${status}\r\n`;
		const redraw = "\x1b[2K\x1b[1A\x1b[2K\x1b[1A\x1b[2K\x1b[G";
		const input = `${frame("pending")}${redraw}${frame("running")}${redraw}${frame("done")}`;
		expect(replay(input).lines).toEqual(["task a: done", "task b: done"]);
	});

	it("joins the rows a long line wraps across back into one line", () => {
		const long = `${"a".repeat(120)}b`;
		const result = replay(`${long}\r\nnext\r\n`);
		expect(result.lines).toEqual([long, "next"]);
		expect(result.rows).toHaveLength(3);
	});

	it("starts each pipe output line at column 0, where PTY output relies on its line discipline", () => {
		expect(replay("one\ntwo\n", { pty: false }).lines).toEqual(["one", "two"]);
		expect(replay("one\ntwo\n", { pty: true }).lines).toEqual(["one", "   two"]);
	});

	it("reads every row of output longer than any scrollback, head and tail", () => {
		const output = Array.from({ length: 20_000 }, (_, index) => `row-${index}`).join("\r\n");
		const head = replay(output, { head: true, rows: 2 });
		expect(head.rows).toEqual([`${RESET}row-0`, `${RESET}row-1`]);
		expect(head.lines).toHaveLength(20_000);
		expect(head.lines.slice(0, 2)).toEqual(["row-0", "row-1"]);
		const tail = replay(output, { head: false, rows: 2 });
		expect(tail.rows).toEqual([`${RESET}row-19998`, `${RESET}row-19999`]);
		expect(tail.lines.slice(-2)).toEqual(["row-19998", "row-19999"]);
	});

	it("skips styling when no rows are requested", () => {
		expect(replay("\x1b[31mred\x1b[0m\r\n", { rows: 0 })).toEqual({ lines: ["red"], rows: [] });
	});

	it("leaves the screen open to redraws after a read in between writes", () => {
		const replay = new TerminalReplay({ pty: true, lines: 100, rows: 100 });
		replay.write("first\r\nbuild 10%");
		expect(replay.read().lines).toEqual(["first", "build 10%"]);
		replay.write("\r\x1b[Kbuild done\r\nlater\r\n");
		expect(replay.read()).toEqual({
			lines: ["first", "build done", "later"],
			rows: ["\x1b[0mfirst", "\x1b[0mbuild done", "\x1b[0mlater"],
		});
	});

	it("applies an escape sequence split across writes", () => {
		const replay = new TerminalReplay({ pty: true, lines: 100, rows: 0 });
		replay.write("abc\x1b[");
		replay.write("2GZ\r\n");
		expect(replay.read().lines).toEqual(["aZc"]);
	});

	it("keeps only the last lines and rows its limits allow while output streams past them", () => {
		const replay = new TerminalReplay({ pty: true, lines: 3, rows: 2 });
		for (let index = 0; index < 10_000; index++) replay.write(`line ${index}\r\n`);
		expect(replay.read()).toEqual({
			lines: ["line 9997", "line 9998", "line 9999"],
			rows: ["\x1b[0mline 9998", "\x1b[0mline 9999"],
		});
	});

	it("returns rows an earlier read already drew, with their colors, after more output", () => {
		const replay = new TerminalReplay({ pty: true, lines: 100, rows: 100 });
		const write = (from: number, to: number) => {
			for (let index = from; index < to; index++) {
				replay.write(index % 2 === 0 ? `\x1b[32mline ${index}\x1b[0m\r\n` : `line ${index}\r\n`);
			}
		};
		write(0, 50);
		replay.read();
		write(50, 100);
		const { lines, rows } = replay.read();
		expect(lines).toEqual(Array.from({ length: 100 }, (_, index) => `line ${index}`));
		expect(rows).toEqual(
			lines.map((line, index) => (index % 2 === 0 ? `\x1b[0m\x1b[38;5;2m${line}` : `\x1b[0m${line}`)),
		);
	});
});
