import { describe, expect, it } from "bun:test";
import { anchoredRows, dropCutImages } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { drawRow } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { duplicated, lines, Vt } from "./vt";

const CURSOR_HIDE = "\x1b[?25l";
const SYNC_BEGIN = "\x1b[?2026h";

describe("history", () => {
	it("writes each batch once, acknowledges its id, and anchors the viewport below it", () => {
		const vt = new Vt({ rows: 6 });
		vt.present({ viewport: ["a1", "a2", "status"], cursor: null });
		expect(vt.present({ history: { id: 1, rows: ["a1", "a2"] }, viewport: ["a3", "status"], cursor: null })).toBe(1);
		// Offered again (an unacknowledged retry): acknowledged without a second copy.
		expect(vt.present({ history: { id: 1, rows: ["a1", "a2"] }, viewport: ["a3", "status"], cursor: null })).toBe(1);
		expect(vt.present({ history: { id: 2, rows: ["a3"] }, viewport: ["a4", "status"], cursor: null })).toBe(2);
		expect(vt.transcript()).toEqual(["a1", "a2", "a3", "a4", "status"]);
	});

	it.each([false, true])("scrolls overflow history in order with an unknown cursor (%s)", blind => {
		const vt = new Vt({ rows: 5, blind, sync: !blind });
		const all: string[] = [];
		for (const id of [1, 2, 3]) {
			const rows = lines(`b${id}.`, 1, 3);
			all.push(...rows);
			vt.present({ viewport: [...rows, "status"], cursor: null });
			vt.present({ history: { id, rows }, viewport: ["status"], cursor: null });
		}
		expect(vt.scrollback()).toEqual(all.slice(0, -4));
		expect(vt.transcript()).toEqual([...all, "status"]);
	});

	it("leaves the shell's lines above the viewport", () => {
		const vt = new Vt({ rows: 6, shell: ["$ omp"] });
		vt.present({ viewport: ["hello", "status"], cursor: null });
		expect(vt.screen().slice(0, 3)).toEqual(["$ omp", "hello", "status"]);
		vt.present({ viewport: lines("v", 1, 6), cursor: null });
		expect(vt.scrollback()).toEqual(["$ omp"]);
		expect(vt.screen()).toEqual(lines("v", 1, 6));
	});
});

describe("viewport", () => {
	it("writes only changed rows and no bytes for an unchanged frame", () => {
		const vt = new Vt({ rows: 6 });
		const frame = { viewport: ["one", "TWO", "three"], cursor: { row: 1, col: 1 } };
		vt.present({ ...frame, viewport: ["one", "two", "three"] });
		const mark = vt.writes.length;
		vt.present(frame);
		expect(vt.since(mark)).toContain("TWO");
		expect(vt.since(mark)).not.toMatch(/one|three/);
		expect(vt.screen().slice(0, 3)).toEqual(frame.viewport);
		const settled = vt.writes.length;
		vt.present(frame);
		expect(vt.since(settled)).toBe("");
	});

	it("clears stale viewport rows without sending them to scrollback", () => {
		const vt = new Vt({ rows: 6 });
		vt.present({ viewport: lines("r", 1, 6), cursor: null });
		vt.present({ viewport: ["r1", "x"], cursor: null });
		expect(vt.screen()).toEqual(["r1", "x", "", "", "", ""]);
		expect(vt.scrollback()).toEqual([]);
	});

	it("width-fits rows with autowrap off and resets styles at row ends", () => {
		const vt = new Vt({ columns: 10, rows: 4 });
		vt.present({ viewport: ["\x1b[31mabcdefghijklmnop", "next"], cursor: null });
		expect(vt.screen().slice(0, 2)).toEqual(["abcdefghij", "next"]);
		expect(vt.term.cell(0, 0)?.fg).not.toEqual(vt.term.cell(0, 1)?.fg);
		expect(vt.term.mode(7)).toBe(1);
	});

	it("closes an open hyperlink at the row end", () => {
		const vt = new Vt({ rows: 3 });
		const mark = vt.writes.length;
		vt.present({ viewport: ["\x1b]8;;https://x.test\x1b\\link", "plain"], cursor: null });
		const bytes = vt.since(mark);
		expect(bytes.indexOf("\x1b]8;;\x1b\\")).toBeLessThan(bytes.indexOf("plain"));
		expect(vt.term.cell(0, 1)?.hyperlinkId ?? 0).toBe(0);
	});

	it("does not erase the last cell of a full-width row", () => {
		const vt = new Vt({ columns: 5, rows: 3 });
		vt.present({ viewport: ["abcde", "fghij"], cursor: null });
		vt.present({ viewport: ["vwxyz", "fghij"], cursor: null });
		expect(vt.screen()).toEqual(["vwxyz", "fghij", ""]);
	});
});

describe("images", () => {
	it("withholds an anchor cut by an oversized viewport without moving its dock", () => {
		const vt = new Vt({ rows: 4 });
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		const image = anchoredRows(sixel, 3);
		const viewport = [...image, "draft", "status"];
		vt.present({ viewport, cursor: { row: 3, col: 2 } });
		expect(vt.writes.join("")).not.toContain(sixel);
		expect(vt.screen()).toEqual(["", "", "draft", "status"]);
		expect(vt.term.cursor).toMatchObject({ x: 2, y: 2 });
		expect(vt.writer.viewportRow(2)).toBe(3);
		const mark = vt.writes.length;
		vt.present({ viewport: [...image, "draft"], cursor: null });
		expect(vt.since(mark)).toContain(sixel);
	});

	it("deduplicates a clipped anchor row pushed into scrollback by a height shrink", async () => {
		const vt = new Vt({ rows: 4, resizeScrollback: "preserve" });
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		const image = anchoredRows(sixel, 3);
		// Row 0 of the clipped viewport is reserved, row 1 is the cut draw row (normalized to blank).
		vt.present({ viewport: [...image, "draft", "status"], cursor: null });
		vt.resize(vt.term.columns, 2);
		await vt.settle();
		expect(vt.scrollback()).toEqual(["", ""]);
		// Retiring the two pushed rows must deduplicate against what the shrink already pushed.
		const cut = image.slice(1);
		dropCutImages(cut, 0);
		vt.present({
			history: { id: 1, rows: cut, originalRows: image.slice(1) },
			viewport: ["draft", "status"],
			cursor: null,
		});
		expect(vt.scrollback()).toEqual(["", ""]);
		expect(vt.screen()).toEqual(["draft", "status"]);
	});

	it("never borrows image rows from normal-screen history on the resize screen", () => {
		const vt = new Vt({ rows: 6 });
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		const image = anchoredRows(sixel, 3);
		const frame = { viewport: [...image.slice(1), "dock"], cursor: null };
		vt.present({ ...frame, history: { id: 1, rows: image.slice(0, 1) } });
		expect(vt.writes.join("")).toContain(sixel);
		vt.resize(21, 6);
		const mark = vt.writes.length;
		vt.present(frame);
		expect(vt.term.isMainScreen).toBe(false);
		expect(vt.since(mark)).not.toContain(sixel);
		vt.present({ viewport: [...image, "dock"], cursor: null });
		expect(vt.since(mark)).toContain(sixel);
	});

	it("streams image data ahead of the frame's synchronized update and places before its rows, once", () => {
		let queued = { uploads: "\x1b_Ga=t,i=7;AAAA\x1b\\", commands: "\x1b_Ga=p,U=1,i=7\x1b\\" };
		const vt = new Vt({
			images: {
				takeSequences: () => {
					const out = queued;
					queued = { uploads: "", commands: "" };
					return out;
				},
			},
		});
		const mark = vt.writes.length;
		vt.present({ viewport: ["caption", "pic"], cursor: null });
		const bytes = vt.since(mark);
		expect(bytes.indexOf("\x1b_Ga=t")).toBeGreaterThanOrEqual(0);
		expect(bytes.indexOf("\x1b_Ga=t")).toBeLessThan(bytes.indexOf("\x1b[?2026h"));
		expect(bytes.indexOf("\x1b[?2026h")).toBeLessThan(bytes.indexOf("\x1b_Ga=p"));
		expect(bytes.indexOf("\x1b_Ga=p")).toBeLessThan(bytes.indexOf("caption"));
		const again = vt.writes.length;
		vt.present({ viewport: ["caption", "pic"], cursor: null });
		expect(vt.since(again)).toBe("");
	});

	it("rewrites rows carrying graphics in place instead of shifting them", () => {
		const vt = new Vt({ rows: 6, sync: false });
		const image = "\x1b_Ga=p,i=1\x1b\\";
		vt.present({ viewport: ["a", `${image}`, "b", "status"], cursor: null });
		const mark = vt.writes.length;
		vt.present({ viewport: [`${image}`, "b", "c", "status"], cursor: null });
		expect(vt.since(mark)).not.toMatch(/\x1b\[\d*[LM]/);
		expect(vt.screen().slice(1, 4)).toEqual(["b", "c", "status"]);
		const removed = vt.writes.length;
		vt.present({ viewport: ["b", "c", "d", "status"], cursor: null });
		expect(vt.since(removed)).not.toMatch(/\x1b\[\d*[LM]/);
		expect(vt.screen().slice(0, 4)).toEqual(["b", "c", "d", "status"]);
	});

	it("erases every destination row when an anchored image shifts up one row", () => {
		const vt = new Vt({ columns: 30, rows: 8 });
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		vt.present({ viewport: ["head", ...anchoredRows(sixel, 3), "more", "status"], cursor: null });
		const mark = vt.writes.length;
		vt.present({ viewport: [...anchoredRows(sixel, 3), "more", "status", "new"], cursor: null });
		const bytes = vt.since(mark);
		// Both reserved destination rows are redrawn (their erase clears stale pixels)
		// before the anchored draw row, even though the middle one is unchanged as a string.
		const beforeImage = bytes.slice(0, bytes.indexOf(sixel));
		expect(beforeImage.split("\r\x1b[0m\x1b[K").length - 1).toBe(2);
		expect(bytes.indexOf(sixel)).toBeGreaterThanOrEqual(0);
		expect(vt.screen().slice(0, 6)).toEqual(["", "", "", "more", "status", "new"]);
		// An unchanged anchored image is only erased, never redrawn.
		const settled = vt.writes.length;
		vt.present({ viewport: [...anchoredRows(sixel, 3), "more", "status", "new"], cursor: null });
		expect(vt.since(settled)).toBe("");
	});

	it("erases every destination row when an anchored image shifts up one row as history retires", () => {
		const vt = new Vt({ columns: 30, rows: 8 });
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		vt.present({ viewport: ["top", "transient", ...anchoredRows(sixel, 3), "more", "status"], cursor: null });
		const mark = vt.writes.length;
		vt.present({
			history: { id: 1, rows: ["top"] },
			viewport: [...anchoredRows(sixel, 3), "more", "status", "new"],
			cursor: null,
		});
		const bytes = vt.since(mark);
		// Both reserved destination rows are redrawn (their erase clears stale pixels)
		// before the anchored draw row, even though the middle one is unchanged as a string.
		const beforeImage = bytes.slice(0, bytes.indexOf(sixel));
		expect(beforeImage.split("\r\x1b[0m\x1b[K").length - 1).toBe(2);
		expect(bytes.indexOf(sixel)).toBeGreaterThanOrEqual(0);
		expect(vt.screen().slice(0, 7)).toEqual(["top", "", "", "", "more", "status", "new"]);
		expect(vt.transcript()).toEqual(["top", "", "", "", "more", "status", "new"]);
	});

	it("erases the rows an anchored image covered when it shrinks out of the viewport", () => {
		const vt = new Vt({ columns: 30, rows: 8 });
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		vt.present({ viewport: ["head", ...anchoredRows(sixel, 3)], cursor: null });
		const mark = vt.writes.length;
		vt.present({ viewport: [...anchoredRows(sixel, 3)], cursor: null });
		const bytes = vt.since(mark);
		// The head row's string is replaced and the still-equal reserved row below it is
		// damaged by the old anchor at the dropped row: both erase before the image redraws,
		// so no stale pixels survive on the row the shrinking image used to cover.
		const beforeImage = bytes.slice(0, bytes.indexOf(sixel));
		expect(beforeImage.split("\r\x1b[0m\x1b[K").length - 1).toBe(2);
		expect(bytes.indexOf(sixel)).toBeGreaterThanOrEqual(0);
		expect(vt.screen().slice(0, 3)).toEqual(["", "", ""]);
	});

	it("erases an anchored image's last row before drawing the image, never after", () => {
		const vt = new Vt({ columns: 30, rows: 8 });
		vt.present({ viewport: ["prose", "stale one", "stale two", "stale three", "more"], cursor: null });
		const mark = vt.writes.length;
		const sixel = '\x1bP9;1;0q"1;1;20;18#0~\x1b\\';
		vt.present({ viewport: ["prose", ...anchoredRows(sixel, 3), "more"], cursor: null });
		const bytes = vt.since(mark);
		// The image's cells start at the restored cursor: an erase there clears the image's bottom row.
		const restored = bytes.slice(bytes.indexOf(sixel) + sixel.length);
		expect(restored.slice(0, restored.search(/\x1b\[\d*B|\n/))).not.toMatch(/\x1b\[\d*K/);
		// The row still loses the older, wider row's text.
		expect(vt.screen().slice(0, 5)).toEqual(["prose", "", "", "", "more"]);
	});
});

describe("cursor", () => {
	it("places a visible cursor at the frame position and hides it for null", () => {
		const vt = new Vt({ rows: 6, shell: ["$ omp"] });
		vt.present({ viewport: ["text", "> abc", "status"], cursor: { row: 1, col: 5 } });
		expect(vt.term.cursor).toMatchObject({ x: 5, y: 2, visible: true });
		vt.present({ viewport: ["text", "> abcd", "status"], cursor: { row: 1, col: 6 } });
		expect(vt.term.cursor).toMatchObject({ x: 6, y: 2, visible: true });
		vt.present({ viewport: ["text", "> abcd", "status"], cursor: null });
		expect(vt.term.cursor.visible).toBe(false);
	});

	it("writes nothing for an unchanged fullscreen frame but still moves and restores the cursor", () => {
		const vt = new Vt({ rows: 4 });
		const frame = { viewport: [], fullscreen: ["text", "> abc"], cursor: { row: 1, col: 5 } };
		vt.present(frame);
		const settled = vt.writes.length;
		vt.present(frame);
		expect(vt.since(settled)).toBe("");

		const moved = { ...frame, cursor: { row: 1, col: 3 } };
		vt.present(moved);
		expect(vt.term.cursor).toMatchObject({ x: 3, y: 1, visible: true });
		vt.present({ ...moved, fullscreen: ["changed", "> abc"] });
		expect(vt.term.cursor).toMatchObject({ x: 3, y: 1, visible: true });
	});

	it("keeps a resting cursor visible through synchronized frames", () => {
		const vt = new Vt({ rows: 4 });
		const mark = vt.writes.length;
		for (let tick = 0; tick < 4; tick++) {
			vt.present({ viewport: [`working ${"|/-\\"[tick]}`, "> "], cursor: { row: 1, col: 2 } });
		}
		const bytes = vt.since(mark);
		// A kitty-style terminal snapshots visibility at BSU: the cursor must be visible at every one.
		let visible = true;
		const presented: boolean[] = [];
		for (const [seq] of bytes.matchAll(/\x1b\[\?(?:25|2026)[hl]/g)) {
			if (seq === SYNC_BEGIN) presented.push(visible);
			else if (seq === CURSOR_HIDE) visible = false;
			else if (seq === "\x1b[?25h") visible = true;
		}
		expect(presented.length).toBe(4);
		expect(presented.every(Boolean)).toBe(true);
		expect(vt.term.cursor).toMatchObject({ x: 2, y: 1, visible: true });
	});
});

describe("unsynchronized frames", () => {
	it("never shows a row twice while content scrolls under fixed chrome", () => {
		const vt = new Vt({ columns: 24, rows: 8, sync: false });
		vt.present({ viewport: [...lines("line ", 1, 6), "status", "editor"], cursor: null });
		const { screens } = vt.presentObserved({ viewport: [...lines("line ", 4, 9), "status", "editor"], cursor: null });
		for (const screen of screens) {
			expect(duplicated(screen)).toEqual([]);
			expect(screen).toContain("status");
		}
		expect(vt.screen()).toEqual([...lines("line ", 4, 9), "status", "editor"]);
		expect(vt.term.scrollbackLength).toBe(0);
	});

	for (const { name, first, history } of [
		{ name: "rows already on screen", first: [...lines("a", 1, 6), "status", "editor"], history: lines("a", 1, 3) },
		{
			name: "rows scrolled out of a clipped viewport",
			first: [...lines("a", 4, 9), "status", "editor"],
			history: lines("a", 1, 5),
		},
	]) {
		it(`keeps chrome visible and scrollback exact when pushing ${name}`, () => {
			const vt = new Vt({ columns: 24, rows: 8, sync: false });
			vt.present({ viewport: first, cursor: null });
			const after = Number(history.at(-1)!.slice(1));
			const tail = lines("a", after + 1, after + 6);
			const { ack, screens } = vt.presentObserved({
				history: { id: 1, rows: history },
				viewport: [...tail, "status", "editor"],
				cursor: null,
			});
			expect(ack).toBe(1);
			for (const screen of screens) {
				expect(screen).toContain("status");
				expect(duplicated(screen)).toEqual([]);
			}
			expect(vt.scrollback()).toEqual(history);
			expect(vt.screen()).toEqual([...tail, "status", "editor"]);
		});
	}
});

describe("fullscreen", () => {
	it("draws on the alternate screen and restores the inline viewport and history", () => {
		const vt = new Vt({ rows: 5 });
		vt.present({ viewport: ["a", "b", "status"], cursor: { row: 2, col: 0 } });
		vt.present({ history: { id: 1, rows: ["a"] }, viewport: ["b", "status"], cursor: { row: 1, col: 0 } });
		expect(
			vt.present({ history: { id: 2, rows: ["b"] }, viewport: [], cursor: null, fullscreen: ["menu", "> item"] }),
		).toBeUndefined();
		expect(vt.term.isMainScreen).toBe(false);
		expect(vt.screen()).toEqual(["menu", "> item", "", "", ""]);
		const mark = vt.writes.length;
		vt.present({ viewport: [], cursor: { row: 1, col: 6 }, fullscreen: ["menu", "> item2"] });
		expect(vt.since(mark)).not.toContain("menu");
		expect(vt.term.cursor).toMatchObject({ x: 6, y: 1, visible: true });
		vt.present({ viewport: ["b", "status"], cursor: { row: 1, col: 0 } });
		expect(vt.term.isMainScreen).toBe(true);
		expect(vt.transcript()).toEqual(["a", "b", "status"]);
		expect(vt.present({ history: { id: 2, rows: ["b"] }, viewport: ["status"], cursor: null })).toBe(2);
		expect(vt.transcript()).toEqual(["a", "b", "status"]);
	});
});

describe("display reset", () => {
	it("clears history and replays the ledger in the same write as the frame", () => {
		const vt = new Vt({ rows: 4 });
		vt.present({ history: { id: 1, rows: lines("old", 1, 6) }, viewport: ["status"], cursor: null });
		expect(vt.term.scrollbackLength).toBeGreaterThan(0);
		vt.writer.resetDisplay();
		expect(vt.invalidations).toEqual(["replay"]);
		const mark = vt.writes.length;
		expect(
			vt.present({
				history: { id: 2, rows: lines("new", 1, 5), kind: "replay" },
				viewport: ["status"],
				cursor: null,
			}),
		).toBe(2);
		expect(vt.writes.length).toBe(mark + 1);
		expect(vt.transcript()).toEqual([...lines("new", 1, 5), "status"]);
	});
});

describe("shutdown", () => {
	it("does not dump a held inline transcript when an emergency interrupts fullscreen", () => {
		const vt = new Vt({ shell: ["shell output"] });
		vt.present({ viewport: [], fullscreen: ["alternate"], cursor: null });
		vt.writer.hold({ history: { id: 1, rows: ["private transcript"] }, viewport: ["draft"], cursor: null });
		vt.writer.stop(true);
		expect(vt.term.isMainScreen).toBe(true);
		expect(vt.transcript()).toEqual(["shell output"]);
	});

	it("leaves the alternate screen and puts the cursor after the content", () => {
		const vt = new Vt({ rows: 6 });
		vt.present({ viewport: ["a", "b", "", ""], cursor: { row: 0, col: 1 } });
		vt.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		vt.writer.stop();
		expect(vt.term.isMainScreen).toBe(true);
		expect(vt.term.cursor).toMatchObject({ x: 0, y: 2, visible: true });
		expect(vt.term.mode(7)).toBe(1);
		expect(vt.screen().slice(0, 2)).toEqual(["a", "b"]);
	});
});

describe("drawRow trailing space trimming", () => {
	it("trims plain and reset-styled trailing spaces while preserving visible trailing styles", () => {
		expect(drawRow("hello     ", 20)).toBe("\rhello\x1b[K");
		expect(drawRow("     ", 20)).toBe("\r\x1b[2K");
		expect(drawRow("\x1b[32mhello\x1b[39m     \x1b[0m", 20)).toBe("\r\x1b[32mhello\x1b[39m\x1b[0m\x1b[K");
		// Foreground RGB 38;2;40;4;7 must not be mistaken for bg(40)/underline(4)/inverse(7).
		expect(drawRow("\x1b[38;2;40;4;7mhi   \x1b[0m", 20)).toBe("\r\x1b[38;2;40;4;7mhi\x1b[0m\x1b[K");
		// Full-width row with non-space at end omits ERASE_LINE_RIGHT.
		expect(drawRow("abcde", 5)).toBe("\rabcde");

		// Visible trailing spaces: bg, 256-color bg, colon bg, inverse, underline, colon underline, strike, overline, OSC 8.
		for (const visible of [
			"\x1b[44mhi   \x1b[0m",
			"\x1b[48;5;196mhi   \x1b[0m",
			"\x1b[48:2::10:20:30mhi   \x1b[0m",
			"\x1b[7mhi   \x1b[0m",
			"\x1b[4mhi   \x1b[0m",
			"\x1b[21mhi   \x1b[0m",
			"\x1b[4:3mhi   \x1b[0m",
			"\x1b[9mhi   \x1b[0m",
			"\x1b[53mhi   \x1b[0m",
			"\x1b]8;;https://example.com\x07hi   \x1b]8;;\x1b\\",
		]) {
			expect(drawRow(visible, 20)).toBe(`\r${visible}\x1b[K`);
		}

		// Closing those attributes before trailing spaces allows trimming again.
		for (const reset of [
			"\x1b[44mhi\x1b[49m   \x1b[0m",
			"\x1b[4mhi\x1b[24m   \x1b[0m",
			"\x1b[4:3mhi\x1b[4:0m   \x1b[0m",
			"\x1b[7mhi\x1b[27m   \x1b[0m",
			"\x1b[9mhi\x1b[29m   \x1b[0m",
			"\x1b[53mhi\x1b[55m   \x1b[0m",
			"\x1b]8;;https://example.com\x07hi\x1b]8;;\x07   ",
		]) {
			expect(drawRow(reset, 20)).not.toContain("   ");
		}
	});
});

describe("synchronized shifting and fullscreen DECSTBM", () => {
	it("rewrites and erases unowned host text when synchronized frame starts with or expands into blank row", () => {
		const vt = new Vt({ columns: 20, rows: 4, sync: true });
		vt.term.write("stale host text");
		vt.writer.start({ row: 0, col: 0 });
		vt.present({ viewport: [""], cursor: null });
		expect(vt.screen()[0]).toBe("");

		const vt2 = new Vt({ columns: 20, rows: 4, sync: true });
		vt2.term.write("row0\r\nstale row 1\x1b[H");
		vt2.writer.start({ row: 0, col: 0 });
		vt2.present({ viewport: ["live"], cursor: null });
		vt2.present({ viewport: ["live", ""], cursor: null });
		expect(vt2.screen().slice(0, 2)).toEqual(["live", ""]);
	});

	it("shifts synchronized inline rows on history retirement or >=3 changed rows, and skips shifts for 1-2 row edits", () => {
		const vt = new Vt({ columns: 30, rows: 6, sync: true });
		vt.present({ viewport: ["r0", "r1", "r2", "r3", "dock0", "dock1"], cursor: null });

		// 1-2 row edit: rewrites in place without DL/IL.
		const smallMark = vt.writes.length;
		vt.present({ viewport: ["r0", "r1-edit", "r2", "r3", "dock0", "dock1"], cursor: null });
		expect(vt.since(smallMark)).not.toMatch(/\x1b\[\d*[LM]/);

		// History retirement shifts surviving viewport rows.
		const shiftMark = vt.writes.length;
		vt.present({
			history: { id: 1, rows: ["r0", "r1-edit"] },
			viewport: ["r2", "r3", "r4", "r5", "dock0", "dock1"],
			cursor: null,
		});
		expect(vt.since(shiftMark)).toMatch(/\x1b\[\d*[LM]/);
		expect(vt.transcript()).toEqual(["r0", "r1-edit", "r2", "r3", "r4", "r5", "dock0", "dock1"]);
	});

	it("skips DECSTBM scrolling on fullscreen frames carrying images or OSC 66 multicell rows", () => {
		const vt = new Vt({ columns: 30, rows: 8, sync: true });
		const osc66Rows = ["\x1b]66;s=2;Big\x1b\\", "", "line-2", "line-3", "line-4", "line-5", "line-6", "dock"];
		vt.present({ viewport: [], fullscreen: osc66Rows, cursor: null });
		const mark = vt.writes.length;
		const scrolled = ["\x1b]66;s=2;Big\x1b\\", "", "line-3", "line-4", "line-5", "line-6", "line-7", "dock"];
		vt.present({ viewport: [], fullscreen: scrolled, cursor: null });
		expect(vt.since(mark)).not.toMatch(/\x1b\[\d+;\d+r/);
		expect(vt.screen()[2]).toBe("line-3");
		expect(vt.screen()[6]).toBe("line-7");
	});
});
