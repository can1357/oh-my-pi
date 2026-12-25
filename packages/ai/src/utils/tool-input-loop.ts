/**
 * Line-cycle detector for streamed tool-call input.
 *
 * Constrained decoding can trap a model in a grammar state where every way to
 * finish is masked but plain rows stay legal; it then cycles through the same
 * few rows until its output budget runs out. One GPT `edit` call repeated
 * `*** End Patch` / `@@:end ` / ` .` for ~125k tokens. The deltas count as
 * stream progress, so idle watchdogs never fire; the provider feeds each delta
 * here and aborts the call once {@link ToolInputLoopDetector.push} reports a loop.
 *
 * A loop is a block of at most {@link MAX_PERIOD} lines repeated back to back at
 * least {@link MIN_REPEATS} times over {@link MIN_LINES} lines or
 * {@link MIN_CHARS} characters: far past any table or fixture a real payload
 * spells out (a 256-entry lookup table of identical rows stays clear).
 */

/** Longest repeating block, in lines, worth looking for. */
const MAX_PERIOD = 8;
/** Fewest back-to-back copies of the block before a run counts as a loop. */
const MIN_REPEATS = 16;
/** Lines a repeating run spans before it counts as a loop. */
const MIN_LINES = 1024;
/** Characters that also make a run of long lines a loop. */
const MIN_CHARS = 64 * 1024;

/** A repeating run of tool-input lines. */
export interface ToolInputLoop {
	/** Lines in the repeating block. */
	period: number;
	/** Back-to-back copies of the block so far. */
	repeats: number;
	/** Lines the run spans. */
	lines: number;
}

/** Stateful detector fed one tool call's input deltas, in order. */
export class ToolInputLoopDetector {
	readonly #separator: string;
	/** The unfinished last line. */
	#pending = "";
	/** The last {@link MAX_PERIOD} complete lines, newest last. */
	readonly #recent: string[] = [];
	/** Per period `p` (index `p - 1`): consecutive lines equal to the line `p` back. */
	readonly #runLines: number[] = Array.from({ length: MAX_PERIOD }, () => 0);
	/** Per period: characters of those lines. */
	readonly #runChars: number[] = Array.from({ length: MAX_PERIOD }, () => 0);

	/**
	 * @param separator Line separator as it appears in the streamed text: `"\n"` for raw
	 *   custom-tool input, the JSON escape `"\\n"` for function-call argument JSON.
	 */
	constructor(separator: string) {
		this.#separator = separator;
	}

	/** Feed a delta; returns the loop the first time the input's tail repeats past the limit. */
	push(delta: string): ToolInputLoop | undefined {
		if (!delta) return undefined;
		const separator = this.#separator;
		// Only the new text, plus a separator split across deltas, can hold a new line end.
		const from = Math.max(0, this.#pending.length - separator.length + 1);
		this.#pending += delta;
		let start = 0;
		let loop: ToolInputLoop | undefined;
		for (let end = this.#pending.indexOf(separator, from); end !== -1 && !loop;) {
			loop = this.#line(this.#pending.slice(start, end));
			start = end + separator.length;
			end = this.#pending.indexOf(separator, start);
		}
		if (start > 0) this.#pending = this.#pending.slice(start);
		return loop;
	}

	#line(line: string): ToolInputLoop | undefined {
		const recent = this.#recent;
		let loop: ToolInputLoop | undefined;
		for (let period = 1; period <= MAX_PERIOD; period += 1) {
			const index = period - 1;
			if (recent.length < period || recent[recent.length - period] !== line) {
				this.#runLines[index] = 0;
				this.#runChars[index] = 0;
				continue;
			}
			this.#runLines[index] += 1;
			this.#runChars[index] += line.length + this.#separator.length;
			// The run's first block has no earlier copy to match, so it adds `period` lines.
			const lines = this.#runLines[index] + period;
			const repeats = Math.floor(lines / period);
			if (!loop && repeats >= MIN_REPEATS && (lines >= MIN_LINES || this.#runChars[index] >= MIN_CHARS)) {
				loop = { period, repeats, lines };
			}
		}
		recent.push(line);
		if (recent.length > MAX_PERIOD) recent.shift();
		return loop;
	}
}
