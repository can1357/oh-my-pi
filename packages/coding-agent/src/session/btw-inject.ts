// No imports: RPC hosts bundle this module (e.g. into a browser webview) to split answers
// the way omp does, without pulling native or Bun-only code.

const INJECT_OPEN = "<inject>";

const INJECT_CLOSE = "</inject>";

/** An answer around its `<inject>` block: the steering prompt a side answer drafted for the main session. */
export interface BtwInjectParts {
	before: string;
	inject: string;
	after: string;
	/** False while no opener has a close: the block may still be streaming, so it runs to the end. */
	closed: boolean;
}

/**
 * Split an answer at its last closed `<inject>` block: the last opener that has a close
 * after it, paired with the first close after it. A tag merely mentioned in prose,
 * before or after the block, cannot capture it. Without a closed block, the last opener
 * runs to the end (`closed: false`); display it only while the answer still streams.
 * Linear: the last opener before the last close is the last one with any close after it.
 */
export function splitBtwInject(answer: string): BtwInjectParts | undefined {
	const lastClose = answer.lastIndexOf(INJECT_CLOSE);
	const open = lastClose === -1 ? -1 : answer.lastIndexOf(INJECT_OPEN, lastClose - INJECT_OPEN.length);
	if (open !== -1) {
		const close = answer.indexOf(INJECT_CLOSE, open + INJECT_OPEN.length);
		return {
			before: answer.slice(0, open),
			inject: answer.slice(open + INJECT_OPEN.length, close),
			after: answer.slice(close + INJECT_CLOSE.length),
			closed: true,
		};
	}
	const streaming = answer.lastIndexOf(INJECT_OPEN);
	if (streaming === -1) return undefined;
	return {
		before: answer.slice(0, streaming),
		inject: answer.slice(streaming + INJECT_OPEN.length),
		after: "",
		closed: false,
	};
}
