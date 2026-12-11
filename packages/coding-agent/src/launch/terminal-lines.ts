/**
 * Process output as a stream of lines, each as a terminal leaves it once the line ends.
 *
 * Programs redraw their current line in place (progress bars, spinners) with
 * `\r`, backspace, erase-in-line and cursor-column moves; here each redraw
 * overwrites the line instead of piling onto it, and every other escape
 * sequence or control character is dropped. A line is final once it ends: a
 * redraw reaching back with a cursor-up move draws on the current line.
 * {@link replayTerminalOutput} replays a whole log on a full virtual terminal
 * instead; this is its streaming counterpart for output matched as it arrives.
 *
 * ```ts
 * const lines = new TerminalLines();
 * lines.write("building 10%\rbuilding 9"); // ""
 * lines.write("0%\x1b[K\r\ndone\n"); // "building 90%\ndone\n"
 * ```
 */

/** Columns a line holds before it wraps onto a new one. */
const MAX_LINE_CHARS = 64 * 1024;
/** Payload an OSC/DCS/APC string may carry before it counts as garbage and output resumes. */
const MAX_STRING_CHARS = 4 * 1024;
/** Parameter bytes a CSI sequence may carry before it is dropped unread. */
const MAX_CSI_CHARS = 64;

/** Control characters that end a printable run; tab prints as text. */
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;

const BS = 0x08;
const LF = 0x0a;
const VT = 0x0b;
const FF = 0x0c;
const CR = 0x0d;
const ESC = 0x1b;
const BEL = 0x07;

/**
 * Parser state between characters: `intermediate` follows an escape's
 * intermediate bytes (`ESC ( B`) up to its final byte, `csi-ignore` reads a CSI
 * sequence this view cannot handle through its final byte, and `string` an
 * OSC, DCS, APC, PM or SOS payload up to BEL or ST.
 */
type State = "ground" | "escape" | "intermediate" | "csi" | "csi-ignore" | "string";

/** Lines of process output with in-line redraws applied; see the module docs. */
export class TerminalLines {
	#line = "";
	#column = 0;
	#state: State = "ground";
	#params = "";
	#stringChars = 0;
	#stringEscape = false;

	/** Feed output; returns the lines it ended, each followed by `\n` (`""` when none ended). */
	write(output: string): string {
		let ended = "";
		let index = 0;
		while (index < output.length) {
			if (this.#state === "ground") {
				CONTROL.lastIndex = index;
				const control = CONTROL.exec(output);
				const end = control ? control.index : output.length;
				while (index < end) {
					if (this.#column >= MAX_LINE_CHARS) ended += this.#end();
					const stop = Math.min(end, index + MAX_LINE_CHARS - this.#column);
					this.#print(output.slice(index, stop));
					index = stop;
				}
				if (!control) break;
				const code = output.charCodeAt(index++);
				if (code === LF || code === VT || code === FF) ended += this.#end();
				else if (code === CR) this.#column = 0;
				else if (code === BS) this.#column = Math.max(0, this.#column - 1);
				else if (code === ESC) this.#state = "escape";
				continue;
			}
			const code = output.charCodeAt(index);
			switch (this.#state) {
				case "escape":
					index++;
					this.#state = "ground";
					if (code === 0x5b) {
						this.#state = "csi";
						this.#params = "";
					} else if (code === 0x5d || code === 0x50 || code === 0x5f || code === 0x5e || code === 0x58) {
						this.#state = "string";
						this.#stringChars = 0;
						this.#stringEscape = false;
					} else if (code >= 0x20 && code <= 0x2f) this.#state = "intermediate";
					// NEL ends the line; RIS resets the terminal, the line with it.
					else if (code === 0x45) ended += this.#end();
					else if (code === 0x63) this.#clear();
					// A control aborts the escape and takes effect itself.
					else if (code < 0x20) index--;
					break;
				case "intermediate":
					index++;
					if (code < 0x20) {
						this.#state = "ground";
						index--;
					} else if (code > 0x2f) this.#state = "ground";
					break;
				case "csi":
				case "csi-ignore":
					index++;
					if (code >= 0x40 && code <= 0x7e) {
						if (this.#state === "csi") ended += this.#dispatch(this.#params, code);
						this.#state = "ground";
					} else if (code >= 0x30 && code <= 0x3f && this.#state === "csi") {
						this.#params += output[index - 1];
						if (this.#params.length > MAX_CSI_CHARS) this.#state = "csi-ignore";
					} else if (code >= 0x20 && code <= 0x3f) this.#state = "csi-ignore";
					else {
						// A control or stray byte aborts the sequence; the control takes effect.
						this.#state = "ground";
						if (code < 0x20) index--;
					}
					break;
				case "string":
					index++;
					if (code === BEL || (this.#stringEscape && code === 0x5c)) this.#state = "ground";
					else if (++this.#stringChars > MAX_STRING_CHARS) this.#state = "ground";
					else this.#stringEscape = code === ESC;
					break;
			}
		}
		return ended;
	}

	/** The line in progress, as drawn so far. */
	get current(): string {
		return this.#line.toWellFormed();
	}

	#print(run: string): void {
		const line = this.#line;
		const column = this.#column;
		if (column === line.length) this.#line = line + run;
		else if (column > line.length) this.#line = line + " ".repeat(column - line.length) + run;
		else this.#line = line.slice(0, column) + run + line.slice(column + run.length);
		this.#column = column + run.length;
	}

	#end(): string {
		const line = this.current;
		this.#clear();
		return `${line}\n`;
	}

	#clear(): void {
		this.#line = "";
		this.#column = 0;
	}

	#moveTo(column: number): void {
		this.#column = Math.min(MAX_LINE_CHARS - 1, Math.max(0, column));
	}

	/** Apply one CSI sequence; returns the line it ended, if any. */
	#dispatch(params: string, final: number): string {
		// SGR is by far the most frequent sequence and changes no text.
		if (final === 0x6d) return "";
		const marker = params.charCodeAt(0);
		const prefixed = marker >= 0x3c && marker <= 0x3f;
		// Of the private families only DECSEL/DECSED (`?K`, `?J`) touch the text: plain erases here.
		if (prefixed && (marker !== 0x3f || (final !== 0x4b && final !== 0x4a))) return "";
		const values = (prefixed ? params.slice(1) : params).split(/[;:]/);
		const first = Number(values[0]) || 0;
		const amount = Math.max(1, first);
		const line = this.#line;
		const column = this.#column;
		switch (final) {
			// EL; ED erases the current line as EL does, and ED 3 only the scrollback.
			case 0x4b:
			case 0x4a:
				if (final === 0x4a && first === 3) break;
				if (first === 0) this.#line = line.slice(0, column);
				else if (first === 1) this.#line = " ".repeat(Math.min(column + 1, line.length)) + line.slice(column + 1);
				else this.#line = "";
				break;
			// CHA, HPA
			case 0x47:
			case 0x60:
				this.#moveTo(amount - 1);
				break;
			// CUP, HVP: the row is another line's business.
			case 0x48:
			case 0x66:
				this.#moveTo(Math.max(1, Number(values[1]) || 0) - 1);
				break;
			// CUF, HPR
			case 0x43:
			case 0x61:
				this.#moveTo(column + amount);
				break;
			// CUB
			case 0x44:
				this.#moveTo(column - amount);
				break;
			// CNL leaves the line for the next one; CPL draws on the current one from column 1.
			case 0x45:
				return this.#end();
			case 0x46:
				this.#column = 0;
				break;
			// ECH
			case 0x58:
				if (column < line.length)
					this.#line =
						line.slice(0, column) +
						" ".repeat(Math.min(amount, line.length - column)) +
						line.slice(column + amount);
				break;
			// DCH
			case 0x50:
				this.#line = line.slice(0, column) + line.slice(column + amount);
				break;
			// ICH
			case 0x40:
				if (column < line.length)
					this.#line = (line.slice(0, column) + " ".repeat(amount) + line.slice(column)).slice(0, MAX_LINE_CHARS);
				break;
		}
		return "";
	}
}
