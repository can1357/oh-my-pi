import { describe, expect, it } from "bun:test";
import type { FramePlan } from "@oh-my-pi/pi-tui/driver/contract";
import { resizeLedger, wrapAt } from "../helpers/Utui1";
import { duplicated, lines, Vt, type VtOptions } from "./vt";

const ED3 = "\x1b[3J";
const ALT_ENTER = "\x1b[?1049h";

const LEDGER = Array.from({ length: 6 }, (_, i) => `entry${i} ${"word ".repeat(3 + i)}`.trim());
const VIEWPORT = ["live", "> prompt"];
const CURSOR = { row: 1, col: 8 };
const inline = { viewport: VIEWPORT, cursor: CURSOR };
const modal = { viewport: [], cursor: null, fullscreen: ["modal"] };
const open = (options: VtOptions = {}) => resizeLedger({ columns: 30, rows: 10, ...options }, LEDGER, inline);

describe("resize", () => {
	it("borrows the alternate screen until the resize settles, without acknowledging history there", async () => {
		const source = open();
		source.vt.resize(24, 10);
		const mark = source.vt.writes.length;
		expect(source.present(source.frame({ id: 99, rows: ["never"] }))).toBeUndefined();
		expect(source.vt.since(mark)).toContain(ALT_ENTER);
		expect(source.vt.term.isMainScreen).toBe(false);
		expect(source.vt.screen().slice(-2)).toEqual(["live", "> prompt"]);
		await source.vt.settle();
		expect(source.vt.term.isMainScreen).toBe(true);
		source.render();
		expect(source.vt.transcript().slice(-2)).toEqual(["live", "> prompt"]);
	});

	it("keeps a short session's viewport at its row on the borrowed screen, moving up only to fit", () => {
		const vt = new Vt({ columns: 30, rows: 10, shell: ["$ omp"] });
		const frame = inline;
		vt.present({ ...frame, history: { id: 1, rows: ["header"] } });
		expect(vt.screen().slice(0, 4)).toEqual(["$ omp", "header", "live", "> prompt"]);
		vt.resize(24, 10);
		vt.present(frame);
		expect(vt.term.isMainScreen).toBe(false);
		expect(vt.screen().slice(0, 4)).toEqual(["", "", "live", "> prompt"]);
		expect(vt.term.cursor).toMatchObject({ x: 8, y: 3 });
		vt.resize(24, 3);
		vt.present(frame);
		expect(vt.screen()).toEqual(["", "live", "> prompt"]);
	});

	it("preserve: repaints only the viewport and keeps old-width history", async () => {
		const source = open({ resizeScrollback: "preserve" });
		const mark = source.vt.writes.length;
		await source.resize(40, 10);
		expect(source.vt.since(mark)).not.toContain(ED3);
		const transcript = source.vt.transcript();
		expect(transcript.slice(-2)).toEqual(["live", "> prompt"]);
		expect(transcript.filter(row => row === "live").length).toBe(1);
		// The 30-column rows stay as written.
		expect(transcript.slice(0, -2)).toEqual(LEDGER.flatMap(line => wrapAt(line, 30)));
	});

	it("rebuild: a height-only grow repaints without replaying", async () => {
		const source = open({ rows: 8, resizeScrollback: "rebuild" });
		const mark = source.vt.writes.length;
		await source.resize(30, 12);
		expect(source.vt.since(mark)).not.toContain(ED3);
		expect(source.acks).toEqual([1]);
		const transcript = source.vt.transcript();
		expect(transcript.slice(-2)).toEqual(["live", "> prompt"]);
		expect(transcript.filter(row => row === "live").length).toBe(1);
	});

	it("append: appends a current-width copy below retained history on width changes only", async () => {
		const source = open({ resizeScrollback: "append" });
		await source.resize(20, 10);
		expect(source.acks).toEqual([1, 2]);
		const transcript = source.vt.transcript();
		const replay = LEDGER.flatMap(line => wrapAt(line, 20));
		expect(transcript.slice(-(replay.length + 2))).toEqual([...replay, "live", "> prompt"]);
		expect(transcript.filter(row => row === "live").length).toBe(1);
		await source.resize(20, 12);
		expect(source.acks).toEqual([1, 2]);
		expect(source.vt.transcript().filter(row => row === "live").length).toBe(1);
	});

	it("keeps live rows out of scrollback on a height shrink of a full screen", async () => {
		const source = open({ shell: lines("$ ", 1, 3) });
		await source.resize(30, 6);
		expect(source.vt.screen().slice(-2)).toEqual(["live", "> prompt"]);
		expect(duplicated(source.vt.transcript())).toEqual([]);
		expect(source.vt.scrollback()).not.toContain("> prompt");
	});

	it("rebuilds on a host that repaints its own grid (ConPTY) instead of probing the anchor", async () => {
		let probes = 0;
		const source = open({
			resizeScrollback: "preserve",
			hostOwnsGrid: () => true,
			queryCursor: async () => {
				probes++;
				return null;
			},
		});
		await source.resize(20, 10);
		expect(probes).toBe(0);
		expect(source.acks).toEqual([1, 2]);
		expect(source.vt.transcript()).toEqual([...LEDGER.flatMap(line => wrapAt(line, 20)), "live", "> prompt"]);
	});

	it("in place: paints nothing until the drag settles, never borrows, never replays", async () => {
		const source = open({ resizeScrollback: "rebuild", inPlaceResize: () => true });
		const mark = source.vt.writes.length;
		source.vt.resize(26, 10);
		expect(source.render()).toBeUndefined();
		source.vt.resize(22, 10);
		const drag = source.vt.writes.length;
		expect(source.render()).toBeUndefined();
		expect(source.vt.writes.length).toBe(drag);
		await source.vt.settle();
		source.render();
		const bytes = source.vt.since(mark);
		expect(bytes).not.toContain(ALT_ENTER);
		expect(bytes).not.toContain(ED3);
		expect(source.vt.invalidations).toEqual([]);
		expect(source.acks).toEqual([1]);
		expect(source.vt.screen().filter(row => row === "live").length).toBe(1);
		expect(source.vt.transcript().slice(-2)).toEqual(["live", "> prompt"]);
	});

	it("consumes Warp's height echo of an alternate-screen toggle", () => {
		const vt = new Vt({ columns: 30, rows: 10, warp: () => true });
		vt.present({ viewport: ["live"], cursor: null });
		vt.present(modal);
		vt.resize(30, 9);
		expect(vt.invalidations).toEqual(["repaint"]);
		const mark = vt.writes.length;
		vt.present(modal);
		expect(vt.since(mark)).toContain("modal");
		vt.present({ viewport: ["live"], cursor: null });
		vt.resize(30, 10);
		expect(vt.invalidations).toEqual(["repaint", "repaint"]);
		const exitMark = vt.writes.length;
		vt.present({ viewport: ["live"], cursor: null });
		expect(vt.since(exitMark)).not.toContain(ALT_ENTER);
		expect(vt.term.isMainScreen).toBe(true);
		expect(vt.screen().filter(row => row === "live").length).toBe(1);
	});

	it("re-anchors after a resize behind a fullscreen frame once it closes", async () => {
		const vt = new Vt({ columns: 30, rows: 10, shell: lines("$ ", 1, 2) });
		vt.present(inline);
		vt.present(modal);
		vt.resize(24, 12);
		vt.present(modal);
		await vt.settle();
		expect(vt.term.isMainScreen).toBe(false);
		expect(vt.present(inline)).toBeUndefined();
		expect(vt.term.isMainScreen).toBe(true);
		await vt.writer.whenAnchored();
		vt.present(inline);
		expect(vt.transcript()).toEqual(["$ 1", "$ 2", "live", "> prompt"]);
	});

	it("stops mid-resize on the normal screen with the cursor below the content", () => {
		const vt = new Vt({ columns: 30, rows: 10 });
		vt.present(inline);
		vt.resize(24, 10);
		vt.present(inline);
		vt.writer.stop();
		expect(vt.term.isMainScreen).toBe(true);
		expect(vt.term.cursor.visible).toBe(true);
		expect(vt.term.cursor.x).toBe(0);
	});

	it("rebuild: replays after a round-trip width change (144 -> 102 -> 144) within one settle window", async () => {
		const source = open({ columns: 144, rows: 10, resizeScrollback: "rebuild" });
		const mark = source.vt.writes.length;
		source.vt.resize(102, 10);
		source.render();
		source.vt.resize(144, 10);
		source.render();
		await source.vt.settle();
		source.render();
		expect(source.vt.since(mark)).toContain(ED3);
		expect(source.acks).toEqual([1, 2]);
		expect(source.vt.transcript().slice(-2)).toEqual(["live", "> prompt"]);
	});

	it("retires an in-flight anchor probe when a new resize arrives before it answers", async () => {
		let probes = 0;
		const resolvers: Array<(pos: { row: number; col: number }) => void> = [];
		const vt = new Vt({
			columns: 144,
			rows: 10,
			inPlaceResize: () => true,
			queryCursor: () => {
				probes++;
				const { promise, resolve } = Promise.withResolvers<{ row: number; col: number }>();
				resolvers.push(resolve);
				return promise;
			},
		});
		vt.present({ viewport: ["=".repeat(144)], cursor: null });
		vt.resize(102, 10);
		// Settle the 102 resize so the first anchor probe is in flight.
		const settleFirst = vt.settle();
		expect(probes).toBe(1);
		// A second resize back to 144 arrives before the first probe replies.
		vt.resize(144, 10);
		resolvers.shift()!({ row: 0, col: 0 });
		await settleFirst;
		// The retired probe must not have invalidated or un-staled the mid-resize writer.
		expect(vt.invalidations).toEqual([]);
		const settleSecond = vt.settle();
		expect(probes).toBe(2);
		resolvers.shift()!({ row: vt.term.cursor.y, col: vt.term.cursor.x });
		await settleSecond;
		expect(vt.invalidations).toEqual(["repaint"]);
		vt.present({ viewport: ["=".repeat(144)], cursor: null });
		expect(vt.screen()[0]).toBe("=".repeat(144));
	});
});

describe("a session drawing only fullscreen frames", () => {
	const SESSION = (rows: number): FramePlan => ({
		viewport: [],
		cursor: { row: rows - 1, col: 2 },
		fullscreen: [...Array.from({ length: rows - 1 }, (_, i) => `t${i}`), "> "],
	});

	it("never clears the shell's scrollback: a rebuild resize repaints, and the exit frame lands below the shell", async () => {
		const vt = new Vt({
			columns: 30,
			rows: 8,
			shell: ["$ one", "$ omp"],
			resizeScrollback: "rebuild",
			canReplay: () => true,
		});
		vt.present(SESSION(8));
		expect(vt.term.isMainScreen).toBe(false);
		vt.resize(24, 8);
		vt.present(SESSION(8));
		await vt.settle();
		expect(vt.invalidations).not.toContain("replay");
		vt.present(SESSION(8));
		expect(vt.screen()).toEqual([...Array.from({ length: 7 }, (_, i) => `t${i}`), ">"]);
		// The shutdown flush: the transcript as history, the dock as the viewport.
		vt.present({ history: { id: 1, rows: ["t0", "t1"] }, viewport: ["> "], cursor: { row: 0, col: 2 } });
		vt.writer.stop();
		expect(vt.writes.join("")).not.toContain(ED3);
		expect(vt.term.isMainScreen).toBe(true);
		expect(vt.transcript()).toEqual(["$ one", "$ omp", "t0", "t1", ">"]);
	});

	it("repaints the alternate screen whole on a display reset instead of clearing the normal screen", () => {
		const vt = new Vt({ columns: 30, rows: 8, shell: ["$ omp"] });
		vt.present(SESSION(8));
		vt.writer.resetDisplay();
		expect(vt.invalidations).toEqual(["repaint"]);
		const mark = vt.writes.length;
		vt.present(SESSION(8));
		// Every row is written again (nothing diffed away).
		expect(vt.since(mark).match(/t\d/g)?.length).toBe(7);
		vt.present({ viewport: ["> "], cursor: { row: 0, col: 2 } });
		expect(vt.writes.join("")).not.toContain(ED3);
		expect(vt.transcript()).toEqual(["$ omp", ">"]);
	});

	it("still clears and replays once inline rows of ours are on the normal screen", () => {
		const vt = new Vt({ columns: 30, rows: 8, canReplay: () => true });
		vt.present({ history: { id: 1, rows: ["old"] }, viewport: ["> "], cursor: { row: 0, col: 2 } });
		vt.present(SESSION(8));
		vt.writer.resetDisplay();
		expect(vt.invalidations).toEqual(["replay"]);
		vt.present({ history: { id: 2, rows: ["old"], kind: "replay" }, viewport: ["> "], cursor: { row: 0, col: 2 } });
		expect(vt.writes.join("")).toContain(ED3);
	});
});
