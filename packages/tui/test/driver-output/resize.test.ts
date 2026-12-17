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

	it("in place: repaints at an unchanged size, keeping the viewport on screen until the settled repaint", async () => {
		// A SIGWINCH that changed nothing (a resize away and back whose signals find the old size, dtach's `-r winch`
		// reattach) asks for it: a client that just attached shows nothing until omp paints. Nothing reflowed,
		// so the erase that keeps a reflow from pushing live rows into scrollback is not needed.
		const source = open({ resizeScrollback: "rebuild", inPlaceResize: () => true });
		const mark = source.vt.writes.length;
		source.vt.resize(30, 10);
		expect(source.render()).toBeUndefined();
		source.vt.resize(30, 10);
		expect(source.vt.writes.length).toBe(mark);
		expect(source.vt.screen()).toContain("live");
		await source.vt.settle();
		const settled = source.vt.writes.length;
		source.render();
		expect(source.vt.since(settled)).toContain("live");
		expect(source.vt.screen().filter(row => row === "live").length).toBe(1);
		expect(source.vt.transcript().slice(-2)).toEqual(["live", "> prompt"]);
	});

	it("repaints at an unchanged size without borrowing the alternate screen or erasing the viewport", async () => {
		// Ghostty sends a SIGWINCH for a pixel-only change of its window: nothing reflowed.
		const source = open();
		const mark = source.vt.writes.length;
		source.vt.resize(30, 10);
		expect(source.render()).toBeUndefined();
		expect(source.vt.writes.length).toBe(mark);
		expect(source.vt.term.isMainScreen).toBe(true);
		await source.vt.settle();
		source.render();
		expect(source.vt.since(mark)).not.toContain(ALT_ENTER);
		expect(source.vt.screen().filter(row => row === "live").length).toBe(1);
	});

	it("rebuilds at an unchanged size on a host that owns its grid", async () => {
		// The writer asks such a host for no cursor report, so its settle rebuilds, as a resize does there.
		const source = open({ hostOwnsGrid: () => true, canReplay: () => true });
		const mark = source.vt.writes.length;
		source.vt.resize(30, 10);
		source.render();
		await source.vt.settle();
		source.render();
		expect(source.vt.since(mark)).toContain(ED3);
		expect(source.vt.transcript().slice(-2)).toEqual(["live", "> prompt"]);
	});

	it("presents a recovered repaint that a later repaint request reaches before the host renders", async () => {
		// The host renders after the recovery asks it to; a request in between must not open a new transaction
		// that holds that frame, or a steady stream of requests paints nothing.
		const source = open({ resizeScrollback: "rebuild", inPlaceResize: () => true });
		source.vt.resize(30, 10);
		source.render();
		await source.vt.settle();
		const mark = source.vt.writes.length;
		source.vt.resize(30, 10);
		source.render();
		expect(source.vt.since(mark)).toContain("live");
	});

	it("asks for the cursor again on a repaint request while its anchor recovery waits", async () => {
		// The request can hide a resize away and back that moved the cursor after the first report was asked for.
		const held: Array<() => void> = [];
		let holding = true;
		const source = open({
			queryCursor: () => {
				const report = () => ({ row: source.vt.term.cursor.y, col: source.vt.term.cursor.x });
				if (!holding) return Promise.resolve(report());
				const { promise, resolve } = Promise.withResolvers<{ row: number; col: number }>();
				held.push(() => resolve(report()));
				return promise;
			},
		});
		for (const columns of [24, 30]) {
			holding = true;
			source.vt.resize(columns, 10);
			const before = held.length;
			const settled = source.vt.settle();
			expect(held).toHaveLength(before + 1);
			source.vt.resize(columns, 10);
			expect(held).toHaveLength(before + 2);
			// Once per recovery: asking again for every request of a burst would hold the frame.
			source.vt.resize(columns, 10);
			expect(held).toHaveLength(before + 2);
			holding = false;
			for (const release of held.splice(0)) release();
			await settled;
			await source.vt.writer.whenAnchored();
			source.render();
		}
		source.render();
		expect(source.vt.transcript().slice(-2)).toEqual(["live", "> prompt"]);
	});

	it("asks again for a fullscreen close's recovery without replaying for a growth settled before it", async () => {
		// The close's recovery settles no transaction: asking again under the growth that settled behind the
		// fullscreen frame would replay history the close never asked for.
		const held: Array<() => void> = [];
		let holding = false;
		const source = open({
			multiplexer: () => true,
			growsBeforeResize: () => true,
			resizeAvoidsAlternate: () => true,
			resizeScrollback: "rebuild",
			queryCursor: () => {
				const report = () => ({ row: source.vt.term.cursor.y, col: source.vt.term.cursor.x });
				if (!holding) return Promise.resolve(report());
				const { promise, resolve } = Promise.withResolvers<{ row: number; col: number }>();
				held.push(() => resolve(report()));
				return promise;
			},
		});
		source.present(modal);
		source.vt.resize(30, 12);
		await source.vt.settle();
		const mark = source.vt.writes.length;
		holding = true;
		source.present(inline);
		source.vt.resize(30, 12);
		holding = false;
		for (const release of held) release();
		await source.vt.writer.whenAnchored();
		source.render();
		expect(source.vt.since(mark)).not.toContain(ED3);
		expect(source.acks).toEqual([1]);
	});

	it("repaints at an unchanged size after a settled resize has painted", async () => {
		const source = open();
		await source.resize(24, 10);
		source.vt.term.write("\x1b[2J");
		source.vt.resize(24, 10);
		source.render();
		await source.vt.settle();
		source.render();
		expect(source.vt.screen()).toContain("live");
	});

	it("keeps a running replay fill through a repaint request at an unchanged size", async () => {
		const long = Array.from({ length: 400 }, (_, i) => `entry${i} ${"word ".repeat(12)}`.trim());
		const source = resizeLedger({ columns: 30, rows: 10, resizeScrollback: "rebuild" }, long, inline);
		await source.resize(24, 10);
		const acks = source.acks.length;
		const mark = source.vt.writes.length;
		source.vt.resize(24, 10);
		source.render();
		await source.vt.settle();
		source.render();
		expect(source.acks.length).toBe(acks);
		expect(source.vt.since(mark)).not.toContain(ED3);
	});

	it("borrows the alternate screen when a real resize joins a repaint transaction", () => {
		const source = open();
		source.vt.resize(30, 10);
		source.vt.resize(24, 10);
		const mark = source.vt.writes.length;
		source.render();
		expect(source.vt.since(mark)).toContain(ALT_ENTER);
	});

	it("repaints a fullscreen frame on a second repaint request inside an open transaction", async () => {
		const vt = new Vt({ columns: 30, rows: 10 });
		vt.present({ viewport: ["live"], cursor: null });
		vt.present(modal);
		vt.resize(30, 10);
		vt.present(modal);
		vt.term.write("\x1b[2J");
		vt.resize(30, 10);
		vt.present(modal);
		await vt.settle();
		vt.present(modal);
		expect(vt.screen()).toContain("modal");
	});

	it("leaves the borrow and replays in one write when a repaint request precedes the rebuild", async () => {
		const source = open({ resizeScrollback: "rebuild", canReplay: () => true });
		source.vt.resize(24, 10);
		source.render();
		await source.vt.settle();
		source.vt.resize(24, 10);
		await source.vt.settle();
		const mark = source.vt.writes.length;
		source.render();
		const leave = source.vt.writes.slice(mark).find(write => write.includes("\x1b[?1049l"));
		expect(leave).toContain(ED3);
	});

	it("repaints a fullscreen frame that answered a recovery on a later repaint request", async () => {
		let probes = 0;
		const vt: Vt = new Vt({
			columns: 30,
			rows: 10,
			queryCursor: async () => {
				probes++;
				return { row: vt.term.cursor.y, col: vt.term.cursor.x };
			},
		});
		vt.present({ viewport: ["live"], cursor: null });
		vt.resize(24, 10);
		await vt.settle();
		vt.present(modal);
		vt.resize(24, 10);
		await vt.settle();
		const mark = vt.writes.length;
		vt.present(modal);
		expect(vt.since(mark)).toContain("modal");
		// The request left the normal screen stale, so the modal's close recovers the anchor.
		const asked = probes;
		vt.present({ viewport: ["live"], cursor: null });
		await vt.writer.whenAnchored();
		expect(probes).toBe(asked + 1);
	});

	it("paints the recovered frame at once after repaint requests that arrived while its recovery waited", async () => {
		// Requests during the wait ask for the cursor again once and open no transaction: one would hold the
		// frame the recovery asks for until the requests stop.
		const held: Array<() => void> = [];
		let holding = true;
		const source = open({
			queryCursor: () => {
				const report = () => ({ row: source.vt.term.cursor.y, col: source.vt.term.cursor.x });
				if (!holding) return Promise.resolve(report());
				const { promise, resolve } = Promise.withResolvers<{ row: number; col: number }>();
				held.push(() => resolve(report()));
				return promise;
			},
		});
		source.vt.resize(24, 10);
		source.render();
		const settled = source.vt.settle();
		for (let request = 0; request < 3; request++) source.vt.resize(24, 10);
		holding = false;
		for (const release of held.splice(0)) release();
		await settled;
		await source.vt.writer.whenAnchored();
		const mark = source.vt.writes.length;
		source.render();
		expect(source.vt.since(mark)).toContain("live");
	});

	it("keeps the growth's replay when a repaint request asks its recovery for the cursor again", async () => {
		// tmux grew before the resize reached us: the re-ask runs on the recovery's own transaction, whose
		// growth still asks for the replay.
		const held: Array<() => void> = [];
		let holding = false;
		let replays = 0;
		const vt: Vt = new Vt({
			columns: 30,
			rows: 6,
			multiplexer: () => true,
			resizeScrollback: "rebuild",
			canReplay: () => true,
			growsBeforeResize: () => true,
			queryCursor: () => {
				const report = () => ({ row: vt.term.cursor.y, col: vt.term.cursor.x });
				if (!holding) return Promise.resolve(report());
				const { promise, resolve } = Promise.withResolvers<{ row: number; col: number }>();
				held.push(() => resolve(report()));
				return promise;
			},
			onInvalidate: request => {
				if (request === "replay") replays++;
			},
		});
		vt.present({ history: { id: 1, rows: lines("h", 1, 8) }, viewport: ["a", "b"], cursor: null });
		vt.resize(30, 9);
		vt.present({ viewport: ["a", "b"], cursor: null });
		holding = true;
		const settled = vt.settle();
		vt.resize(30, 9);
		expect(held).toHaveLength(2);
		holding = false;
		for (const release of held.splice(0)) release();
		await settled;
		await vt.writer.whenAnchored();
		expect(replays).toBe(1);
	});

	it("consumes Warp's echo that arrives inside an open repaint transaction", () => {
		const vt = new Vt({ columns: 30, rows: 10, warp: () => true, inPlaceResize: () => true });
		vt.present({ viewport: ["live"], cursor: null });
		vt.present(modal);
		vt.present({ viewport: ["live"], cursor: null });
		vt.resize(30, 10);
		const mark = vt.writes.length;
		vt.resize(30, 9);
		expect(vt.since(mark)).toBe("");
		expect(vt.screen()).toContain("live");
	});

	it("takes a height change of one row as a resize step once a real resize joined the repaint transaction", () => {
		const vt = new Vt({ columns: 30, rows: 10, warp: () => true });
		vt.present({ viewport: ["live"], cursor: null });
		vt.resize(30, 10);
		vt.resize(24, 10);
		vt.present({ viewport: ["live"], cursor: null });
		expect(vt.term.isMainScreen).toBe(false);
		const invalidations = vt.invalidations.length;
		vt.resize(24, 9);
		expect(vt.invalidations.slice(invalidations)).toEqual([]);
	});

	it("repaints the normal screen a fullscreen frame covered through a resize away and back it never heard of", async () => {
		// The covered rows rewrapped at 10 columns although the size is back at 30; one SIGWINCH at that size asks
		// for the repaint.
		const vt = new Vt({ columns: 30, rows: 10 });
		const rows = lines("live-", 0, 5).map(row => `${row}:${"x".repeat(20)}`);
		vt.present({ viewport: rows, cursor: null });
		vt.present(modal);
		vt.term.resize(10, 10);
		vt.term.resize(30, 10);
		vt.writer.resize(30, 10);
		await vt.settle();
		vt.present({ viewport: rows, cursor: null });
		await vt.settle();
		vt.present({ viewport: rows, cursor: null });
		expect(vt.screen().filter(row => row.startsWith("live-"))).toEqual(rows);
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

	it("still consumes Warp's echo after a repaint request at an unchanged size settled", async () => {
		const vt = new Vt({ columns: 30, rows: 10, warp: () => true });
		vt.present({ viewport: ["live"], cursor: null });
		vt.present(modal);
		vt.resize(30, 10);
		await vt.settle();
		const invalidations = vt.invalidations.length;
		vt.resize(30, 9);
		expect(vt.invalidations.slice(invalidations)).toEqual(["repaint"]);
	});

	it("keeps one settle for repaint requests at an unchanged size while the transaction is open", () => {
		let scheduled = 0;
		const vt = new Vt({
			columns: 30,
			rows: 10,
			schedule: () => {
				scheduled++;
				return () => {};
			},
		});
		vt.present(inline);
		for (let request = 0; request < 3; request++) vt.resize(30, 10);
		expect(scheduled).toBe(1);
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
