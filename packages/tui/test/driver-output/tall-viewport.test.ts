import { describe, expect, it } from "bun:test";
import type { FramePlan } from "@oh-my-pi/pi-tui/driver/contract";
import { Vt } from "./vt";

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

/** A description of the difference after one frame, or undefined when the screen is right. */
function mismatchAfter(vt: Vt, sequence: FrameSequence, seed: number, step: number): string | undefined {
	const { plan, written } = sequence.frame(step);
	vt.present(plan);
	const expected = newestRows(written, SCREEN_ROWS);
	if (JSON.stringify(vt.screen()) === JSON.stringify(expected)) return undefined;
	return `seed ${seed} step ${step}\nscreen:\n${vt.screen().join("\n")}\nexpected:\n${expected.join("\n")}`;
}

function firstMismatch(seed: number, synchronizedOutput: boolean): string | undefined {
	const sequence = new FrameSequence(new RandomSource(seed));
	const vt = new Vt({ columns: SCREEN_COLUMNS, rows: SCREEN_ROWS, sync: synchronizedOutput });
	const reports = Array.from({ length: STEPS_PER_SEED }, (_, step) => mismatchAfter(vt, sequence, seed, step));
	return reports.find(report => report !== undefined);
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
});
