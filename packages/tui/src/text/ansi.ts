/**
 * Escape-sequence tokenizing and SGR state tracking for styled terminal text.
 *
 * Every complete escape sequence is one zero-width token: CSI, OSC (BEL or ST
 * terminated), APC/SOS/PM strings, DCS strings (including tmux passthrough,
 * whose payload doubles every ESC) and two/three-byte escapes. An incomplete
 * sequence is not an escape; its bytes stay ordinary text.
 */

import { escapeLength } from "@oh-my-pi/pi-utils/ansi-escape";

/** Call `visit` with the start and length of each complete escape sequence in `text`, in order. */
export function forEachEscape(text: string, visit: (at: number, length: number) => void): void {
	for (let i = text.indexOf("\x1b"); i !== -1; i = text.indexOf("\x1b", i)) {
		const length = escapeLength(text, i);
		if (length === 0) {
			i++;
			continue;
		}
		visit(i, length);
		i += length;
	}
}

/** One escape sequence or one run of text between escapes. */
export interface Token {
	readonly text: string;
	readonly escape: boolean;
}

/** Split styled text into escape sequences and the text runs between them. */
export function tokens(text: string): Token[] {
	const out: Token[] = [];
	let start = 0;
	forEachEscape(text, (at, length) => {
		if (at > start) out.push({ text: text.slice(start, at), escape: false });
		out.push({ text: text.slice(at, at + length), escape: true });
		start = at + length;
	});
	if (start < text.length) out.push({ text: text.slice(start), escape: false });
	return out;
}

/** `text` without any complete escape sequence. */
export function stripEscapes(text: string): string {
	let out = "";
	let start = 0;
	forEachEscape(text, (at, length) => {
		if (at > start) out += text.slice(start, at);
		start = at + length;
	});
	return start === 0 ? text : out + text.slice(start);
}

/** Closes an OSC 8 hyperlink: an empty target, BEL-terminated like the links the renderer opens. */
export const HYPERLINK_CLOSE = "\x1b]8;;\x07";

/**
 * `text` closed when it ends inside an OSC 8 hyperlink. A cut that lands inside a link otherwise leaves
 * every cell after it — the ellipsis, the row's padding, a separator, the next column — opening that link.
 */
export function closeOpenHyperlink(text: string): string {
	return hyperlinkOpen(text) ? `${text}${HYPERLINK_CLOSE}` : text;
}

/** Whether `text` ends inside an OSC 8 hyperlink: its last OSC 8 sequence names a target. */
export function hyperlinkOpen(text: string): boolean {
	if (!text.includes("\x1b]8;")) return false;
	let open = false;
	forEachEscape(text, (at, length) => {
		if (!text.startsWith("\x1b]8;", at)) return;
		const end = at + length - (text[at + length - 1] === "\x07" ? 1 : 2);
		const separator = text.indexOf(";", at + 4);
		if (separator >= 0 && separator < end) open = separator + 1 < end;
	});
	return open;
}

/** Parameters of an SGR sequence (`ESC [ … m`), or undefined for any other token. */
export function sgrParams(sequence: string): string | undefined {
	return sequence.length >= 3 && sequence.startsWith("\x1b[") && sequence.endsWith("m")
		? sequence.slice(2, -1)
		: undefined;
}

const MARK = "\u0000";

/** The opening and closing escapes `style` wraps around its text: lets painters reopen a style after resets inside other styled text. */
export function sgrPair(style: (text: string) => string): [string, string] {
	const styled = style(MARK);
	const at = styled.indexOf(MARK);
	return at === -1 ? ["", ""] : [styled.slice(0, at), styled.slice(at + 1)];
}

/** Attribute SGR codes (bold, faint, italic, underline, blink, inverse, hidden, strike, overline). */
const ATTRIBUTE_CODES: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 8, 9, 53]);

/** Attribute-off codes with the attribute code each turns off (22 is handled apart: it ends both 1 and 2). */
const ATTRIBUTE_ON: Readonly<Record<number, number>> = { 23: 3, 24: 4, 25: 5, 27: 7, 28: 8, 29: 9, 55: 53 };

/**
 * The SGR state in effect after a run of styled text: foreground, background,
 * underline color and attributes, each as the SGR parameters that set it.
 */
export class SgrState {
	#fg: string | undefined;
	#bg: string | undefined;
	#underlineColor: string | undefined;
	readonly #attributes = new Set<number>();

	/** Apply every SGR sequence in `text`. */
	feed(text: string): this {
		if (!text.includes("\x1b[")) return this;
		for (const token of tokens(text)) {
			if (!token.escape) continue;
			const params = sgrParams(token.text);
			if (params !== undefined) this.apply(params);
		}
		return this;
	}

	/** Apply the parameters of one SGR sequence. */
	apply(params: string): void {
		const parts = params.split(";");
		for (let i = 0; i < parts.length; i++) {
			const raw = parts[i]!;
			if (raw.includes(":")) {
				const head = Number(raw.slice(0, raw.indexOf(":")));
				if (head === 38) this.#fg = raw;
				else if (head === 48) this.#bg = raw;
				else if (head === 58) this.#underlineColor = raw;
				else if (head === 4) this.#attributes.add(4);
				continue;
			}
			const code = raw === "" ? 0 : Number(raw);
			if (code === 0) this.reset();
			else if (code === 38 || code === 48 || code === 58) {
				const mode = parts[i + 1];
				const extra = mode === "5" ? 2 : mode === "2" ? 4 : 0;
				if (extra === 0 || i + extra >= parts.length) break;
				const value = parts.slice(i, i + extra + 1).join(";");
				if (code === 38) this.#fg = value;
				else if (code === 48) this.#bg = value;
				else this.#underlineColor = value;
				i += extra;
			} else if (code === 39) this.#fg = undefined;
			else if (code === 49) this.#bg = undefined;
			else if (code === 59) this.#underlineColor = undefined;
			else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) this.#fg = raw;
			else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) this.#bg = raw;
			else if (ATTRIBUTE_CODES.has(code)) this.#attributes.add(code);
			else if (code === 21) this.#attributes.delete(4);
			else if (code === 22) {
				this.#attributes.delete(1);
				this.#attributes.delete(2);
			} else if (ATTRIBUTE_ON[code] !== undefined) this.#attributes.delete(ATTRIBUTE_ON[code]);
		}
	}

	reset(): void {
		this.#fg = undefined;
		this.#bg = undefined;
		this.#underlineColor = undefined;
		this.#attributes.clear();
	}

	/** No color or attribute is active. */
	get plain(): boolean {
		return (
			this.#fg === undefined &&
			this.#bg === undefined &&
			this.#underlineColor === undefined &&
			this.#attributes.size === 0
		);
	}

	/** The SGR that sets the active background, or undefined when none is. */
	get background(): string | undefined {
		return this.#bg === undefined ? undefined : `\x1b[${this.#bg}m`;
	}

	/** One SGR sequence re-establishing the whole state ("" when plain). */
	open(): string {
		const params: string[] = [...this.#attributes].sort((a, b) => a - b).map(String);
		if (this.#fg !== undefined) params.push(this.#fg);
		if (this.#bg !== undefined) params.push(this.#bg);
		if (this.#underlineColor !== undefined) params.push(this.#underlineColor);
		return params.length === 0 ? "" : `\x1b[${params.join(";")}m`;
	}
}
