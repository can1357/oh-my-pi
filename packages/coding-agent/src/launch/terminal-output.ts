/**
 * Daemon unit output replayed on a virtual terminal, read back as the terminal
 * left it: redrawn lines appear once, in their last state, and cursor moves,
 * erases and the alternate screen take effect instead of leaking as text.
 * {@link TerminalLines} is the streaming counterpart for output matched as it
 * arrives.
 *
 * ```ts
 * const replay = new TerminalReplay({ pty: true, lines: 100, rows: 0 });
 * replay.write("build 10%\r");
 * replay.write("\x1b[Kbuild done\r\n");
 * replay.read().lines; // ["build done"]
 * ```
 */
import { type BufferCell, type BufferLine, Terminal } from "@oh-my-pi/pi-utils/vterm";
import { DAEMON_PTY_COLUMNS, DAEMON_PTY_ROWS } from "../daemon/protocol";

/**
 * Characters replayed per terminal write, and the scrollback rows the terminal
 * keeps. Text scrolls at most one row per character into the scrollback (a
 * `CSI n S` scroll aside), so a write never pushes out a row before it is read.
 */
const REPLAY_CHUNK_CHARS = 4_096;

/** What a {@link TerminalReplay} keeps. */
export interface TerminalReplayOptions {
	/** The output went through a PTY; pipe output has no line discipline turning `\n` into `\r\n`. */
	pty: boolean;
	/** Keep the first lines and rows instead of the last. */
	head?: boolean;
	/** Plain lines kept at most. */
	lines: number;
	/** Styled rows kept at most; 0 skips styling. */
	rows: number;
}

/** Output as a terminal shows it so far. */
export interface TerminalReplayRead {
	/** Every line as plain text: rows it wrapped across joined, trailing blanks and blank trailing lines dropped. */
	lines: string[];
	/** Terminal rows with their styles (attributes and colors as SGR), trailing blank rows dropped. */
	rows: string[];
}

/** SGR of a cell's foreground or background: 24-bit, palette, or none (the default color). */
function colorCodes(cell: BufferCell, foreground: boolean): number[] {
	const rgb = foreground ? cell.isFgRGB() : cell.isBgRGB();
	const palette = foreground ? cell.isFgPalette() : cell.isBgPalette();
	if (!rgb && !palette) return [];
	const color = foreground ? cell.getFgColor() : cell.getBgColor();
	const base = foreground ? 38 : 48;
	return rgb ? [base, 2, (color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff] : [base, 5, color];
}

/** The SGR sequence that draws `cell`'s attributes and colors ("" for a plain cell). */
function cellStyle(cell: BufferCell): string {
	const codes: number[] = [];
	if (cell.isBold()) codes.push(1);
	if (cell.isDim()) codes.push(2);
	if (cell.isItalic()) codes.push(3);
	if (cell.isUnderline()) codes.push(4);
	if (cell.isInverse()) codes.push(7);
	if (cell.isStrikethrough()) codes.push(9);
	if (cell.isOverline()) codes.push(53);
	codes.push(...colorCodes(cell, true), ...colorCodes(cell, false));
	return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}

/** One row as styled text, trailing blank cells dropped. */
function styledRow(line: BufferLine, cell: BufferCell): string {
	// Joined at the end: a string built with `+=` keeps every piece alive for as long as the row is kept.
	const rendered: string[] = [];
	let pending = "";
	let style: string | undefined;
	for (let column = 0; column < line.length;) {
		if (!line.getCell(column, cell)) break;
		const chars = cell.getChars() || " ";
		const next = cellStyle(cell);
		if (next !== style) {
			pending += `\x1b[0m${next}`;
			style = next;
		}
		pending += chars;
		if (chars !== " ") {
			rendered.push(pending);
			pending = "";
		}
		column += Math.max(1, cell.getWidth());
	}
	return rendered.join("");
}

/** End of the chunk starting at `start`: after its last newline when it has one, never inside a surrogate pair. */
function chunkEnd(output: string, start: number): number {
	let end = Math.min(output.length, start + REPLAY_CHUNK_CHARS);
	if (end === output.length) return end;
	const newline = output.lastIndexOf("\n", end - 1);
	if (newline >= start) return newline + 1;
	const code = output.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end--;
	return end;
}

/**
 * Joins terminal rows into lines and keeps them within a replay's limits. Blank
 * lines and rows are held until a later one has text, so trailing blanks never
 * count.
 */
class RowSink {
	lines: string[] = [];
	/** Rows in order: a cell grid until a read draws it, its styled text after ("" when blank). */
	styled: (BufferLine | string)[] = [];
	// The logical line being read: its earlier rows' text, and its latest row.
	#joined = "";
	#last: BufferLine | undefined;
	#lastText = "";
	#blankLines = 0;
	#blankRows = 0;

	constructor(readonly options: TerminalReplayOptions) {}

	/** A sink that continues from this one's state into lists of its own: reading the live screen commits nothing. */
	fork(): RowSink {
		const fork = new RowSink(this.options);
		fork.#joined = this.#joined;
		fork.#last = this.#last;
		fork.#lastText = this.#lastText;
		fork.#blankLines = this.#blankLines;
		fork.#blankRows = this.#blankRows;
		return fork;
	}

	take(row: BufferLine): void {
		if (this.#last && row.isWrapped) this.#joined += this.#last.translateToString(false);
		else this.end();
		this.#last = row;
		this.#lastText = row.translateToString(true);
		const { head, rows } = this.options;
		if (rows === 0 || (head && this.styled.length >= rows)) return;
		if (this.#lastText.trimEnd() === "") {
			this.#blankRows++;
			return;
		}
		for (; this.#blankRows > 0; this.#blankRows--) this.styled.push("");
		this.styled.push(row);
		// Trim in batches so a long tail does not shift the window on every row.
		if (!head && this.styled.length >= 2 * rows) this.styled.splice(0, this.styled.length - rows);
	}

	/** End the logical line being read. */
	end(): void {
		if (!this.#last) return;
		const line = (this.#joined + this.#lastText).trimEnd();
		this.#joined = "";
		this.#last = undefined;
		if (line === "") {
			this.#blankLines++;
			return;
		}
		const { head, lines } = this.options;
		if (head && this.lines.length >= lines) return;
		for (; this.#blankLines > 0; this.#blankLines--) this.lines.push("");
		this.lines.push(line);
		if (!head && this.lines.length >= 2 * lines) this.lines.splice(0, this.lines.length - lines);
	}
}

/**
 * Output replayed on a terminal of the daemon's PTY size as it arrives, every
 * row read back, including the ones that scrolled out of any scrollback a
 * terminal would keep: rows are read as they leave the screen. The virtual
 * terminal parses on write, so each {@link write} returns with its output
 * applied.
 */
export class TerminalReplay {
	readonly #terminal: Terminal;
	readonly #sink: RowSink;

	constructor(options: TerminalReplayOptions) {
		this.#sink = new RowSink({
			...options,
			lines: Math.max(0, Math.floor(options.lines)),
			rows: Math.max(0, Math.floor(options.rows)),
		});
		this.#terminal = new Terminal({
			cols: DAEMON_PTY_COLUMNS,
			rows: DAEMON_PTY_ROWS,
			scrollback: REPLAY_CHUNK_CHARS,
			convertEol: !options.pty,
		});
	}

	write(output: string): void {
		const normal = this.#terminal.buffer.normal;
		for (let start = 0; start < output.length;) {
			const end = chunkEnd(output, start);
			this.#terminal.write(output.slice(start, end));
			start = end;
			for (let row = 0; row < normal.baseY; row++) this.#sink.take(normal.getLine(row)!);
			this.#terminal.discardScrollback();
		}
	}

	/** The lines and rows so far: the ones that left the screen, then the screen as it stands (the alternate one while a program shows it). */
	read(): TerminalReplayRead {
		const sink = this.#sink;
		const screen = this.#terminal.buffer.active;
		const tail = sink.fork();
		for (let row = screen.baseY; row < screen.length; row++) tail.take(screen.getLine(row)!);
		tail.end();
		const { head, lines: lineLimit, rows: rowLimit } = sink.options;
		const lines = [...sink.lines, ...tail.lines];
		const cell = screen.getNullCell();
		const draw = (row: BufferLine | string) => (typeof row === "string" ? row : styledRow(row, cell));
		if (!head && sink.styled.length > rowLimit) sink.styled.splice(0, sink.styled.length - rowLimit);
		// Rows that left the screen no longer change, so keep their text: a cell grid is many times its size.
		for (let i = 0; i < sink.styled.length; i++) sink.styled[i] = draw(sink.styled[i]);
		const styled = [...sink.styled, ...tail.styled];
		// `slice(-0)` keeps everything: a zero limit keeps nothing.
		const rows = rowLimit === 0 ? [] : head ? styled.slice(0, rowLimit) : styled.slice(-rowLimit);
		return {
			lines: lineLimit === 0 ? [] : head ? lines.slice(0, lineLimit) : lines.slice(-lineLimit),
			rows: rows.map(draw),
		};
	}
}
