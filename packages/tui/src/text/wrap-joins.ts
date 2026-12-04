import { stripEscapes } from "./ansi";
import { replaceTabs } from "./width";

/**
 * Find whitespace dropped at each soft wrap. Call in painted row order; a hard
 * break has no join. The first `decorative` cells of `text` are decoration (a
 * code indent), not source: no join ever restores them.
 */
export function wrapJoins(text: string, decorative = 0): (row: string) => string | undefined {
	const source = replaceTabs(stripEscapes(text));
	let offset = 0;
	let first = true;
	return row => {
		const plain = stripEscapes(row).trimEnd();
		let join: string | undefined;
		if (plain) {
			const start = source.indexOf(plain, offset);
			if (start >= 0) {
				const from = offset < decorative ? Math.min(decorative, start) : offset;
				const gap = source.slice(from, start);
				if (!first && !gap.includes("\n") && !gap.trim()) join = gap;
				offset = start + plain.length;
			}
		} else if (!first) {
			const newline = source.indexOf("\n", offset);
			if (newline >= 0) offset = newline + 1;
		}
		first = false;
		return join;
	};
}
