// No imports: RPC hosts bundle this module (e.g. into a browser webview) to split answers
// the way omp does, without pulling native or Bun-only code.

const INJECT_OPEN = "<inject>";

const INJECT_CLOSE = "</inject>";

const SELF_CLOSING_RE = /<inject\s*\/>/g;

/** An answer around its `<inject>` block: the steering prompt a side answer drafted for the main session. */
export interface BtwInjectParts {
	before: string;
	inject: string;
	after: string;
	/** False while no opener has a close: the block may still be streaming, so it runs to the end. */
	closed: boolean;
	/** True for `<inject/>` or an empty `<inject></inject>`: pass the user's message verbatim. */
	verbatim: boolean;
}

function findLastSelfClosing(answer: string): { start: number; end: number } | undefined {
	SELF_CLOSING_RE.lastIndex = 0;
	let last: { start: number; end: number } | undefined;
	let match: RegExpExecArray | null;
	while ((match = SELF_CLOSING_RE.exec(answer)) !== null) {
		last = { start: match.index, end: match.index + match[0].length };
	}
	return last;
}

/**
 * Split an answer at its last closed `<inject>` block (`<inject>…</inject>` or `<inject/>`):
 * compares the last paired opener/closer with the last self-closing tag and picks whichever
 * occurs later. A tag merely mentioned in prose before or after cannot capture it. Without a
 * closed block, the last opener runs to the end (`closed: false`); display it only while the
 * answer still streams.
 */
export function splitBtwInject(answer: string): BtwInjectParts | undefined {
	const lastClose = answer.lastIndexOf(INJECT_CLOSE);
	const pairedOpen = lastClose === -1 ? -1 : answer.lastIndexOf(INJECT_OPEN, lastClose - INJECT_OPEN.length);
	const selfClosing = findLastSelfClosing(answer);
	if (pairedOpen !== -1 || selfClosing !== undefined) {
		if (selfClosing !== undefined && (pairedOpen === -1 || selfClosing.start > pairedOpen)) {
			return {
				before: answer.slice(0, selfClosing.start),
				inject: "",
				after: answer.slice(selfClosing.end),
				closed: true,
				verbatim: true,
			};
		}
		const close = answer.indexOf(INJECT_CLOSE, pairedOpen + INJECT_OPEN.length);
		const inject = answer.slice(pairedOpen + INJECT_OPEN.length, close);
		return {
			before: answer.slice(0, pairedOpen),
			inject,
			after: answer.slice(close + INJECT_CLOSE.length),
			closed: true,
			verbatim: inject.trim().length === 0,
		};
	}
	const streaming = answer.lastIndexOf(INJECT_OPEN);
	if (streaming === -1) return undefined;
	return {
		before: answer.slice(0, streaming),
		inject: answer.slice(streaming + INJECT_OPEN.length),
		after: "",
		closed: false,
		verbatim: false,
	};
}
