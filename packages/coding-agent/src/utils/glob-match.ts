export interface AnchoredGlobOptions {
	/** Treat `?` as exactly one arbitrary character; otherwise it is a literal. */
	singleChar?: boolean;
}

/**
 * Matches all of `text` against a case-sensitive glob whose `*` is any run of characters and, with
 * {@link AnchoredGlobOptions.singleChar}, whose `?` is any one character. The literals between `*`s
 * have a fixed length, so the first and last are checked as prefix and suffix and each middle one
 * takes its leftmost occurrence after the previous one, which is enough to decide the glob without
 * backtracking. A `.*` regex backtracks polynomially on non-matching input and blocks the event loop
 * for minutes on multi-KB text (#20591).
 */
export function anchoredGlobMatches(pattern: string, text: string, options?: AnchoredGlobOptions): boolean {
	const singleChar = options?.singleChar === true;
	const parts = pattern.split("*");
	const head = parts[0]!;
	if (parts.length === 1) return head.length === text.length && segmentMatchesAt(head, text, 0, singleChar);
	const tail = parts[parts.length - 1]!;
	const end = text.length - tail.length;
	if (
		end < head.length ||
		!segmentMatchesAt(head, text, 0, singleChar) ||
		!segmentMatchesAt(tail, text, end, singleChar)
	)
		return false;
	let pos = head.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const part = parts[i]!;
		if (part.length === 0) continue;
		const index = findSegment(part, text, pos, end - part.length, singleChar);
		if (index === -1) return false;
		pos = index + part.length;
	}
	return true;
}

function segmentMatchesAt(segment: string, text: string, at: number, singleChar: boolean): boolean {
	if (!singleChar || !segment.includes("?")) return text.startsWith(segment, at);
	if (at + segment.length > text.length) return false;
	for (let i = 0; i < segment.length; i++) {
		const char = segment[i];
		if (char !== "?" && char !== text[at + i]) return false;
	}
	return true;
}

/** Leftmost start in `[from, last]` where `segment` matches, or -1. */
function findSegment(segment: string, text: string, from: number, last: number, singleChar: boolean): number {
	if (!singleChar || !segment.includes("?")) {
		const index = text.indexOf(segment, from);
		return index === -1 || index > last ? -1 : index;
	}
	for (let at = from; at <= last; at++) {
		if (segmentMatchesAt(segment, text, at, true)) return at;
	}
	return -1;
}
