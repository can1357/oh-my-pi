/**
 * ANSI escape-sequence length scanning for terminal control sequences.
 *
 * Every complete escape sequence is one zero-width span: CSI, OSC (BEL or ST
 * terminated), APC/SOS/PM strings, DCS strings (including tmux passthrough,
 * whose payload doubles every ESC) and two/three-byte escapes. Incomplete
 * sequences return 0.
 */

const ESC = 0x1b;
const BEL = 0x07;
const BACKSLASH = 0x5c;

/** Length of the complete escape sequence starting at `at`, or 0 when there is none. */
export function escapeLength(text: string, at: number): number {
	if (text.charCodeAt(at) !== ESC) return 0;
	const kind = text.charCodeAt(at + 1);
	switch (kind) {
		case 0x5b: // CSI
			return csiLength(text, at);
		case 0x5d: // OSC
		case 0x5f: // APC
		case 0x58: // SOS
		case 0x5e: // PM
			return stringLength(text, at, true);
		case 0x50: // DCS (tmux passthrough doubles embedded ESCs)
			return stringLength(text, at, false);
		default: {
			if (Number.isNaN(kind)) return 0;
			let i = at + 1;
			while (i < text.length && isIntermediate(text.charCodeAt(i))) i++;
			const final = text.charCodeAt(i);
			return final >= 0x30 && final <= 0x7e ? i + 1 - at : 0;
		}
	}
}

function isIntermediate(code: number): boolean {
	return code >= 0x20 && code <= 0x2f;
}

function csiLength(text: string, at: number): number {
	let i = at + 2;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code >= 0x30 && code <= 0x3f) i++;
		else break;
	}
	while (i < text.length && isIntermediate(text.charCodeAt(i))) i++;
	const final = text.charCodeAt(i);
	return final >= 0x40 && final <= 0x7e ? i + 1 - at : 0;
}

function stringLength(text: string, at: number, bel: boolean): number {
	for (let i = at + 2; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (bel && code === BEL) return i + 1 - at;
		if (code !== ESC) continue;
		const next = text.charCodeAt(i + 1);
		if (next === BACKSLASH) return i + 2 - at;
		if (next === ESC && !bel) {
			i++;
			continue;
		}
		return 0;
	}
	return 0;
}
