import { describe, expect, it } from "bun:test";
import type { FramePlan } from "@oh-my-pi/pi-tui/driver/contract";
import { Vt as VirtualTerminal } from "./vt";

const SCREEN_ROWS = 12;
const SCREEN_COLUMNS = 40;
const SEED_COUNT = 60;
const STEPS_PER_SEED = 40;
const BOX_BOTTOM = "box-bottom";

type HistoryBatch = FramePlan["history"];

/** Deterministic pseudo-random numbers, so a failure names the seed that reproduces it. */
class RandomSource {
	#state: number;

	constructor(seed: number) {
		this.#state = seed >>> 0;
	}

	next(): number {
		this.#state = (this.#state * 1664525 + 1013904223) >>> 0;
		return this.#state / 2 ** 32;
	}

	below(limit: number): number {
		return Math.floor(this.next() * limit);
	}
}

/** The rows of a tool block that is still streaming: it grows, changes and retires its oldest rows. */
class StreamingBlock {
	#rows: string[] = [];
	readonly #random: RandomSource;

	constructor(random: RandomSource) {
		this.#random = random;
	}

	/** Apply one random change; returns the rows it retired (none for most changes). */
	mutate(step: number): string[] {
		const roll = this.#random.next();
		if (roll < 0.5) return this.#append(step);
		if (roll < 0.6) return this.#change(step);
		if (roll < 0.8) return this.#retire();
		return [];
	}

	/** The viewport: the block, then a bottom border, a gap and a status row that changes every frame. */
	viewport(step: number): string[] {
		return [...this.#rows, BOX_BOTTOM, "", `status ${step}`];
	}

	/** A cursor somewhere in the viewport most of the time, hidden otherwise. */
	cursorIn(viewportLength: number): FramePlan["cursor"] {
		if (this.#random.next() < 0.2) return null;
		return { row: this.#random.below(viewportLength), col: this.#random.below(10) };
	}

	#append(step: number): string[] {
		this.#rows.push(`out ${step} ${"x".repeat(this.#random.below(20))}`);
		return [];
	}

	#change(step: number): string[] {
		if (this.#rows.length === 0) return [];
		this.#rows[this.#random.below(this.#rows.length)] = `chg ${step}`;
		return [];
	}

	#retire(): string[] {
		if (this.#rows.length < 2) return [];
		const count = 1 + this.#random.below(this.#rows.length - 1);
		return this.#rows.splice(0, count);
	}
}

/** Rows handed to the writer as history, in order, under increasing batch ids. */
class HistoryLog {
	readonly #committed: string[] = [];
	#lastId = 0;

	commit(rows: readonly string[]): HistoryBatch {
		if (rows.length === 0) return undefined;
		this.#committed.push(...rows);
		this.#lastId++;
		return { id: this.#lastId, rows: [...rows] };
	}

	/** Everything written so far: committed history, then the live viewport. */
	writtenWith(viewport: readonly string[]): string[] {
		return [...this.#committed, ...viewport];
	}
}

/** Frames of a streaming transcript, with the rows each one must leave on screen. */
class FrameSequence {
	readonly #block: StreamingBlock;
	readonly #log = new HistoryLog();

	constructor(random: RandomSource) {
		this.#block = new StreamingBlock(random);
	}

	frame(step: number): { readonly plan: FramePlan; readonly written: string[] } {
		const history = this.#log.commit(this.#block.mutate(step));
		const viewport = this.#block.viewport(step);
		const plan = { viewport, history, cursor: this.#block.cursorIn(viewport.length) };
		return { plan, written: this.#log.writtenWith(viewport) };
	}
}

/** The newest `rows` rows of what was written, padded with blank rows below. */
function newestRows(written: readonly string[], rows: number): string[] {
	const tail = written.slice(Math.max(0, written.length - rows)).map(row => row.trimEnd());
	return [...tail, ...Array<string>(rows - tail.length).fill("")];
}

/** A description of how the screen differs from `expected`, or undefined when it matches. */
function screenDifference(
	virtualTerminal: VirtualTerminal,
	expected: readonly string[],
	label: string,
): string | undefined {
	if (JSON.stringify(virtualTerminal.screen()) === JSON.stringify(expected)) return undefined;
	return `${label}\nscreen:\n${virtualTerminal.screen().join("\n")}\nexpected:\n${expected.join("\n")}`;
}

function mismatchAfter(
	virtualTerminal: VirtualTerminal,
	sequence: FrameSequence,
	seed: number,
	step: number,
): string | undefined {
	const { plan, written } = sequence.frame(step);
	virtualTerminal.present(plan);
	return screenDifference(virtualTerminal, newestRows(written, SCREEN_ROWS), `seed ${seed} step ${step}`);
}

function firstMismatch(seed: number, synchronizedOutput: boolean): string | undefined {
	const sequence = new FrameSequence(new RandomSource(seed));
	const virtualTerminal = new VirtualTerminal({
		columns: SCREEN_COLUMNS,
		rows: SCREEN_ROWS,
		sync: synchronizedOutput,
	});
	const reports = Array.from({ length: STEPS_PER_SEED }, (_, step) =>
		mismatchAfter(virtualTerminal, sequence, seed, step),
	);
	return reports.find(report => report !== undefined);
}

/** One scripted frame: the viewport to show, and the rows it hands over to history. */
interface ScriptedFrame {
	readonly viewport: string[];
	readonly retired: string[];
}

const numberedRows = (first: number, last: number): string[] =>
	Array.from({ length: last - first + 1 }, (_, index) => `row ${first + index}`);

const withFooter = (rows: readonly string[], status: number): string[] => [...rows, BOX_BOTTOM, "", `status ${status}`];

const editedRows = numberedRows(1, 10).map(row => (row === "row 6" ? "edited 6" : row));

/** From exactly full (12 rows), to one row over (13), to an edit while clipped, to rows retired into history. */
const CLIPPING_SCRIPT: readonly ScriptedFrame[] = [
	{ viewport: withFooter(numberedRows(1, 9), 1), retired: [] },
	{ viewport: withFooter(numberedRows(1, 10), 2), retired: [] },
	{ viewport: withFooter(editedRows, 3), retired: [] },
	{ viewport: withFooter(editedRows.slice(3), 4), retired: ["row 1", "row 2", "row 3"] },
];

/** A description of how the cursor, parked on the last viewport row, differs from where it must be on screen. */
function cursorDifference(
	virtualTerminal: VirtualTerminal,
	written: readonly string[],
	label: string,
): string | undefined {
	const expectedRow = Math.min(written.length, SCREEN_ROWS) - 1;
	if (virtualTerminal.term.cursor.y === expectedRow) return undefined;
	return `${label}\ncursor row ${virtualTerminal.term.cursor.y}, expected ${expectedRow}`;
}

function mismatchAfterScripted(
	virtualTerminal: VirtualTerminal,
	log: HistoryLog,
	frame: ScriptedFrame,
	index: number,
): string | undefined {
	const cursor = { row: frame.viewport.length - 1, col: 0 };
	virtualTerminal.present({ viewport: frame.viewport, history: log.commit(frame.retired), cursor });
	const written = log.writtenWith(frame.viewport);
	const label = `scripted frame ${index}`;
	return (
		screenDifference(virtualTerminal, newestRows(written, SCREEN_ROWS), label) ??
		cursorDifference(virtualTerminal, written, label)
	);
}

function scriptedMismatches(synchronizedOutput: boolean): (string | undefined)[] {
	const virtualTerminal = new VirtualTerminal({
		columns: SCREEN_COLUMNS,
		rows: SCREEN_ROWS,
		sync: synchronizedOutput,
	});
	const log = new HistoryLog();
	return CLIPPING_SCRIPT.map((frame, index) => mismatchAfterScripted(virtualTerminal, log, frame, index));
}

describe("inline viewport taller than the screen", () => {
	it.each([true, false])(
		"leaves exactly the newest rows on screen while streaming (synchronized output %s)",
		synchronizedOutput => {
			const seeds = Array.from({ length: SEED_COUNT }, (_, index) => index + 1);
			const mismatches = seeds.map(seed => firstMismatch(seed, synchronizedOutput)).filter(report => report);
			expect(mismatches).toEqual([]);
		},
	);

	it("scripts a viewport that is exactly full, then one row over the screen", () => {
		expect(CLIPPING_SCRIPT[0]!.viewport).toHaveLength(SCREEN_ROWS);
		expect(CLIPPING_SCRIPT[1]!.viewport).toHaveLength(SCREEN_ROWS + 1);
		expect(CLIPPING_SCRIPT[2]!.viewport).toHaveLength(SCREEN_ROWS + 1);
	});

	it.each([true, false])(
		"shows the exact rows after growing past the screen height, editing while clipped and retiring rows (synchronized output %s)",
		synchronizedOutput => {
			expect(scriptedMismatches(synchronizedOutput)).toEqual(CLIPPING_SCRIPT.map(() => undefined));
		},
	);
});
