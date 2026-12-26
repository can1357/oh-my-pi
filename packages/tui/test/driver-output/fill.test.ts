import { describe, expect, it } from "bun:test";
import { lines, Vt } from "./vt";

const SYNC_BEGIN = "\x1b[?2026h";

/** `count` history rows about `width` cells wide: a replay far past one write's budget. */
function longHistory(count: number, width = 199): string[] {
	return lines("h", 1, count).map(row => row.padEnd(width, "."));
}

/** Run scheduled fill chunks until a few rounds pass without a write. */
async function drain(vt: Vt): Promise<void> {
	for (let idle = 0; idle < 3;) {
		const mark = vt.writes.length;
		await vt.settle();
		idle = vt.writes.length === mark ? idle + 1 : 0;
	}
}

describe("history fill", () => {
	it("shows the final screen at once, then fills scrollback oldest first under it in bounded updates", async () => {
		const vt = new Vt({ columns: 200, rows: 8 });
		const history = longHistory(400);
		const mark = vt.writes.length;
		expect(vt.present({ history: { id: 1, rows: history, kind: "replay" }, viewport: ["live"], cursor: null })).toBe(
			1,
		);
		const final = [...history.slice(-7), "live"];
		expect(vt.screen()).toEqual(final);
		expect(vt.scrollback()).toEqual([]);

		let filled = vt.writes.length;
		for (let idle = 0; idle < 3;) {
			await vt.settle();
			if (vt.writes.length === filled) {
				idle++;
				continue;
			}
			idle = 0;
			filled = vt.writes.length;
			// Every chunk ends with the screen it began with.
			expect(vt.screen()).toEqual(final);
		}

		const writes = vt.writes.slice(mark);
		expect(writes.length).toBeGreaterThan(2);
		for (const write of writes) {
			expect(write.split(SYNC_BEGIN).length - 1).toBeLessThanOrEqual(1);
			expect(write.length).toBeLessThan(72 * 1024);
		}
		expect(vt.transcript()).toEqual([...history, "live"]);
	});

	it("carries at least as much history as screen per chunk when the styled screen outweighs the budget", async () => {
		const vt = new Vt({ columns: 100, rows: 40 });
		// About 2 KiB of SGR per row: the 40-row screen alone is past the largest chunk budget.
		const history = lines("h", 1, 600).map(row => `${row} ${"\x1b[38;2;10;20;30mx\x1b[39m".repeat(80)}`);
		const mark = vt.writes.length;
		vt.present({ history: { id: 1, rows: history, kind: "replay" }, viewport: ["live"], cursor: null });
		await drain(vt);
		const size = history.reduce((sum, row) => sum + row.length, 0);
		// One row per chunk would send the screen 560 times, about 40 times the history.
		expect(vt.since(mark).length).toBeLessThan(size * 3);
		expect(vt.transcript().map(row => row.split(" ")[0])).toEqual([...lines("h", 1, 600), "live"]);
	});

	it("lets a frame held for the terminal's drain go before the next chunk", async () => {
		const vt = new Vt({ columns: 200, rows: 8 });
		const history = longHistory(400);
		vt.present({ history: { id: 1, rows: history, kind: "replay" }, viewport: ["live"], cursor: null });
		await vt.settle();
		const held = { viewport: ["typed"], cursor: null };
		vt.writer.hold(held);
		const mark = vt.writes.length;
		await drain(vt);
		expect(vt.writes.length).toBe(mark);
		vt.present(held);
		await drain(vt);
		expect(vt.transcript()).toEqual([...history, "typed"]);
	});

	it("keeps frames live during a fill: the screen updates in place and new history joins after the replay", async () => {
		const vt = new Vt({ columns: 200, rows: 8 });
		const history = longHistory(400);
		vt.present({ history: { id: 1, rows: history, kind: "replay" }, viewport: ["live"], cursor: null });
		expect(vt.present({ history: { id: 2, rows: ["new1", "new2"] }, viewport: ["typing"], cursor: null })).toBe(2);
		expect(vt.screen()).toEqual([...history.slice(-5), "new1", "new2", "typing"]);
		// The viewport grows: the newest history row above it moves to the end of what scrollback still owes.
		vt.present({ viewport: ["typing", "more"], cursor: { row: 1, col: 4 } });
		expect(vt.screen()).toEqual([...history.slice(-4), "new1", "new2", "typing", "more"]);
		await drain(vt);
		expect(vt.transcript()).toEqual([...history, "new1", "new2", "typing", "more"]);
		expect(vt.term.cursor).toMatchObject({ x: 4, y: 7 });
	});

	it("writes each prompt mark once, where its row enters scrollback or stays on screen", async () => {
		const vt = new Vt({ columns: 200, rows: 8 });
		const history = longHistory(400);
		const early = "\x1b]133;A;early\x07";
		const late = "\x1b]133;A;late\x07";
		vt.present({
			history: {
				id: 1,
				rows: history,
				kind: "replay",
				marks: [
					{ row: 10, before: early, after: "" },
					{ row: 398, before: late, after: "" },
				],
			},
			viewport: ["live"],
			cursor: null,
		});
		vt.present({ viewport: ["live", "grown"], cursor: null });
		await drain(vt);
		const bytes = vt.writes.join("");
		expect(bytes.split(early).length - 1).toBe(1);
		expect(bytes.split(late).length - 1).toBe(1);
		expect(vt.transcript()).toEqual([...history, "live", "grown"]);
	});

	it("drops a fill a resize interrupts, and replays even after a height-only resize", async () => {
		const vt = new Vt({ columns: 200, rows: 8, resizeScrollback: "rebuild", canReplay: () => true });
		vt.present({ history: { id: 1, rows: longHistory(400), kind: "replay" }, viewport: ["live"], cursor: null });
		vt.resize(200, 10);
		vt.present({ viewport: ["live"], cursor: null });
		const mark = vt.writes.length;
		await vt.settle();
		// No chunk ran after the resize: only the borrow's exit.
		expect(vt.since(mark)).not.toContain("h1.");
		expect(vt.invalidations.at(-1)).toBe("replay");
	});

	it("writes everything a fill still owes when the writer stops", () => {
		const vt = new Vt({ columns: 200, rows: 8 });
		const history = longHistory(400);
		vt.present({ history: { id: 1, rows: history, kind: "replay" }, viewport: ["live"], cursor: null });
		vt.writer.stop();
		expect(vt.transcript()).toEqual([...history, "live"]);
	});

	it("writes a replay that fits one budget in a single update", () => {
		const vt = new Vt({ columns: 20, rows: 8 });
		const mark = vt.writes.length;
		vt.present({ history: { id: 1, rows: lines("h", 1, 40), kind: "replay" }, viewport: ["live"], cursor: null });
		expect(vt.writes.length - mark).toBe(1);
		expect(vt.transcript()).toEqual([...lines("h", 1, 40), "live"]);
	});
});
