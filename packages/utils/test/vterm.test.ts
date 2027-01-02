import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Terminal } from "../src/vterm";

interface Snapshot {
	lines: string[];
	wraps: boolean[];
	length: number;
	baseY: number;
	viewportY: number;
	cursorX: number;
	cursorY: number;
}

function snapshot(terminal: Terminal): Snapshot {
	const buffer = terminal.buffer.active;
	return {
		lines: Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? ""),
		wraps: Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.isWrapped ?? false),
		length: buffer.length,
		baseY: buffer.baseY,
		viewportY: buffer.viewportY,
		cursorX: buffer.cursorX,
		cursorY: buffer.cursorY,
	};
}

function screen(lines: string[], cursorX: number, cursorY: number, wrapped: number[] = [], baseY = 0): Snapshot {
	return {
		lines,
		wraps: lines.map((_, row) => wrapped.includes(row)),
		length: lines.length,
		baseY,
		viewportY: baseY,
		cursorX,
		cursorY,
	};
}

async function write(terminal: Terminal, data: string | Uint8Array): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	terminal.write(data, resolve);
	await promise;
}

describe("vterm xterm-compatible golden streams", () => {
	test("wraps command output and preserves physical-line metadata", async () => {
		const terminal = new Terminal({ cols: 8, rows: 3, scrollback: 5, allowProposedApi: true });
		await write(terminal, "command output wraps");
		expect(snapshot(terminal)).toEqual(screen(["command ", "output w", "raps"], 4, 2, [1, 2]));
	});

	test("consumes SGR while retaining palette and rendition cell data", async () => {
		const terminal = new Terminal({ cols: 12, rows: 3, scrollback: 5, allowProposedApi: true });
		await write(terminal, "\x1b[31mred\x1b[0m \x1b[1;34mbold\x1b[0m\r\n");
		expect(snapshot(terminal)).toEqual(screen(["red bold", "", ""], 0, 1));
		const line = terminal.buffer.active.getLine(0)!;
		expect(line.getCell(0)!.isFgPalette()).toBe(true);
		expect(line.getCell(0)!.getFgColor()).toBe(1);
		expect(line.getCell(4)!.isBold()).toBe(1);
		expect(line.getCell(4)!.getFgColor()).toBe(4);
	});

	test("carriage return overwrites progress in place", async () => {
		const terminal = new Terminal({ cols: 12, rows: 3, scrollback: 5 });
		await write(terminal, "Progress 10%\rProgress 90%");
		expect(snapshot(terminal)).toEqual(screen(["Progress 90%", "", ""], 12, 0));
	});

	test("enters, draws, and restores the alternate screen", async () => {
		const terminal = new Terminal({ cols: 10, rows: 3, scrollback: 5 });
		await write(terminal, "shell\r\n");
		await write(terminal, "\x1b[?1049h\x1b[2J\x1b[Htop\r\nmid\r\nbot");
		expect(snapshot(terminal)).toEqual(screen(["top", "mid", "bot"], 3, 2));
		await write(terminal, "\x1b[?1049l");
		expect(snapshot(terminal)).toEqual(screen(["shell", "", ""], 0, 1));
	});

	test("evicts scrollback at the configured line limit", async () => {
		const terminal = new Terminal({ cols: 6, rows: 3, scrollback: 2 });
		await write(terminal, "1\r\n2\r\n3\r\n4\r\n5\r\n6");
		expect(snapshot(terminal)).toEqual(screen(["2", "3", "4", "5", "6"], 1, 2, [], 2));
	});

	test("wraps a wide grapheme before the right boundary", async () => {
		const terminal = new Terminal({ cols: 5, rows: 3, scrollback: 3 });
		await write(terminal, new Uint8Array([0x31, 0x32, 0x33, 0x34, 0xe7]));
		await write(terminal, new Uint8Array([0x95, 0x8c, 0x5a]));
		expect(snapshot(terminal)).toEqual(screen(["1234", "界Z", ""], 3, 1, [1]));
	});

	test("reflows wrapped lines across successive resizes", async () => {
		const terminal = new Terminal({ cols: 6, rows: 3, scrollback: 5 });
		await write(terminal, "abcdefGHIJK\r\nlast");
		expect(snapshot(terminal)).toEqual(screen(["abcdef", "GHIJK", "last"], 4, 2, [1]));
		terminal.resize(4, 4);
		expect(snapshot(terminal)).toEqual(screen(["abcd", "efGH", "IJK", "last"], 3, 3, [1, 2]));
		terminal.resize(8, 2);
		expect(snapshot(terminal)).toEqual(screen(["abcdefGH", "IJK", "last"], 3, 1, [1], 1));
	});

	test("does not convert unused screen rows into scrollback on resize", async () => {
		const terminal = new Terminal({ cols: 10, rows: 6, scrollback: 20 });
		await write(terminal, "top\r\nnext");
		terminal.resize(8, 3);
		expect(snapshot(terminal)).toEqual(screen(["top", "next", ""], 4, 1));
	});

	test("applies cursor edits inside a DEC scrolling region", async () => {
		const terminal = new Terminal({ cols: 8, rows: 4 });
		await write(terminal, "aaaa\r\nbbbb\r\ncccc\r\ndddd\x1b[2;4r\x1b[2;1H\x1b[LXX\x1b[4;1H\x1b[M");
		expect(snapshot(terminal)).toEqual(screen(["aaaa", "XX", "bbbb", ""], 0, 3));
	});

	test("ignores private and intermediate CSI sequences without a handler", async () => {
		const terminal = new Terminal({ cols: 8, rows: 3 });
		// DECSC at the origin: a mis-dispatched `CSI < u` / `CSI > 1 u` would restore it.
		await write(terminal, "\x1b7top\r\nmid");
		// Kitty keyboard pop/push/query, modifyOtherKeys, XTSMGRAPHICS, DECSCUSR.
		await write(terminal, "\x1b[<u\x1b[>1u\x1b[?u\x1b[>4;1m\x1b[?2;1;0S\x1b[0 q!");
		expect(snapshot(terminal)).toEqual(screen(["top", "mid!", ""], 4, 1));
		const cell = terminal.buffer.active.getLine(1)!.getCell(3)!;
		expect(cell.isBold()).toBe(0);
		expect(cell.isUnderline()).toBe(0);
		// The unprefixed identifiers keep their meaning.
		await write(terminal, "\x1b[u\x1b[1m*");
		expect(terminal.buffer.active.getLine(0)!.translateToString(true)).toBe("*op");
		expect(terminal.buffer.active.getLine(0)!.getCell(0)!.isBold()).toBe(1);
	});

	test("keeps ASCII bases joined to combining marks and keycap sequences", async () => {
		const terminal = new Terminal({ cols: 8, rows: 2 });
		await write(terminal, "xa\u0301y1\uFE0F\u20E3z");
		const line = terminal.buffer.active.getLine(0)!;
		expect(line.getCell(0)!.getChars()).toBe("x");
		expect(line.getCell(1)!.getChars()).toBe("a\u0301");
		expect(line.getCell(2)!.getChars()).toBe("y");
		expect(line.getCell(3)!.getChars()).toBe("1\uFE0F\u20E3");
		expect(line.getCell(5)!.getChars()).toBe("z");
		expect(terminal.buffer.active.cursorX).toBe(6);
	});

	test("attaches a combining mark from a later write to the previous cell", async () => {
		const terminal = new Terminal({ cols: 6, rows: 2 });
		await write(terminal, "aa");
		await write(terminal, "\u0301b");
		const line = terminal.buffer.active.getLine(0)!;
		expect(line.getCell(0)!.getChars()).toBe("a");
		expect(line.getCell(1)!.getChars()).toBe("a\u0301");
		expect(line.getCell(2)!.getChars()).toBe("b");
		expect(terminal.buffer.active.cursorX).toBe(3);
	});

	test("a retained line cannot alter live output after reflow", async () => {
		const terminal = new Terminal({ cols: 4, rows: 2 });
		await write(terminal, "\u00e9\u00e9\u00e9\u00e9");
		const retained = terminal.buffer.active.getLine(0)!;
		terminal.resize(5, 2);
		Reflect.set(retained.cells[0]!, "chars", "X");
		expect(terminal.buffer.active.getLine(0)!.translateToString(true)).toBe("\u00e9\u00e9\u00e9\u00e9");
	});

	test("discards oversized CSI bodies across writes and recovers on final byte or ESC", async () => {
		const finalExit = new Terminal({ cols: 20, rows: 3 });
		await write(finalExit, "hi");
		// Fill to the 1024-unit CSI limit with bold+padding, then cross it in a later write.
		await write(finalExit, `\x1b[1;${"0".repeat(1022)}`);
		await write(finalExit, "999");
		await write(finalExit, "31m!\x1b[1;34m*");
		expect(snapshot(finalExit)).toEqual(screen(["hi!*", "", ""], 4, 0));
		const lineA = finalExit.buffer.active.getLine(0)!;
		expect(lineA.getCell(2)!.isBold()).toBe(0);
		expect(lineA.getCell(2)!.isFgPalette()).toBe(false);
		expect(lineA.getCell(3)!.isBold()).toBe(1);
		expect(lineA.getCell(3)!.isFgPalette()).toBe(true);
		expect(lineA.getCell(3)!.getFgColor()).toBe(4);

		const escapeExit = new Terminal({ cols: 20, rows: 3 });
		await write(escapeExit, "hi");
		await write(escapeExit, `\x1b[1;${"0".repeat(1022)}`);
		await write(escapeExit, "999");
		await write(escapeExit, "\x1b[31m*");
		expect(snapshot(escapeExit)).toEqual(screen(["hi*", "", ""], 3, 0));
		const lineB = escapeExit.buffer.active.getLine(0)!;
		expect(lineB.getCell(2)!.isBold()).toBe(0);
		expect(lineB.getCell(2)!.isFgPalette()).toBe(true);
		expect(lineB.getCell(2)!.getFgColor()).toBe(1);
	});

	test("scrolls with S/T while retaining history and leaving rows outside DEC regions untouched", async () => {
		const normal = new Terminal({ cols: 8, rows: 3, scrollback: 2 });
		await write(normal, "r1\r\nr2\r\nr3\r\nr4\r\nr5");
		// Full normal screen S retains scrollback; T shifts only the viewport.
		await write(normal, "\x1b[2S");
		expect(snapshot(normal)).toEqual(screen(["r3", "r4", "r5", "", ""], 2, 2, [], 2));
		await write(normal, "\x1b[1;1Haa\x1b[2;1Hbb\x1b[3;1Hcc\x1b[2T");
		expect(snapshot(normal)).toEqual(screen(["r3", "r4", "", "", "aa"], 2, 2, [], 2));
		// Scrolling by capacity - 1 keeps the newest line when evicting a full buffer.
		await write(normal, "\x1b[4S");
		expect(snapshot(normal)).toEqual(screen(["aa", "", "", "", ""], 2, 2, [], 2));

		const region = new Terminal({ cols: 8, rows: 5, scrollback: 2 });
		await write(region, "h1\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5\x1b[2;4r");
		await write(region, "\x1b[2S");
		expect(snapshot(region)).toEqual(screen(["h1", "r1", "r4", "", "", "r5"], 0, 0, [], 1));
		await write(region, "\x1b[3;1Hxx\x1b[4;1Hyy\x1b[2T");
		expect(snapshot(region)).toEqual(screen(["h1", "r1", "", "", "r4", "r5"], 2, 3, [], 1));
		await write(region, "\x1b[9999S");
		expect(snapshot(region)).toEqual(screen(["h1", "r1", "", "", "", "r5"], 2, 3, [], 1));
		await write(region, "\x1b[2;1Ha\x1b[3;1Hb\x1b[4;1Hc\x1b[9999T");
		expect(snapshot(region)).toEqual(screen(["h1", "r1", "", "", "", "r5"], 1, 3, [], 1));
	});

	test("handles 309-digit S and T counts without hanging", () => {
		const entry = path.join(import.meta.dir, "../src/vterm.ts");
		const script = [
			`import { Terminal } from ${JSON.stringify(entry)};`,
			`const count = "9".repeat(309);`,
			`for (const dir of ["S", "T"]) {`,
			`  const term = new Terminal({ cols: 8, rows: 3, scrollback: 2 });`,
			`  term.write("a\\r\\nb\\r\\nc\\r\\nd\\r\\ne");`,
			`  term.write("\\x1b[" + count + dir + "\\rdone");`,
			`  const buf = term.buffer.active;`,
			`  const rows = Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true) ?? "");`,
			`  if (dir === "S" && rows.join("|") !== "||||done") throw new Error("S:" + rows.join("|"));`,
			`  if (dir === "T" && rows.join("|") !== "a|b|||done") throw new Error("T:" + rows.join("|"));`,
			`}`,
		].join("\n");
		const proc = Bun.spawnSync([process.execPath, "--no-install", "-e", script], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
		});
		expect(proc.exitedDueToTimeout, "subprocess timed out").not.toBe(true);
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
	});
});
