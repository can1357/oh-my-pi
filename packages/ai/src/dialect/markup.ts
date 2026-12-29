/**
 * The markup a scanner acts on, as the defuser (`utils/tool-markup-defuse.ts`)
 * needs it. Each scanner declares its own from the token tables it scans with.
 */

/** One piece of markup as regex sources; a defused copy has a zero-width space between `head` and `tail`. */
export interface MarkupOpener {
	readonly head: string;
	readonly tail: string;
}

function escapeRegex(text: string): string {
	return text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
}

/**
 * Openers for literal tokens, split after the first character. A token holding
 * another one past its start is left out: the inner one already breaks it.
 */
export function literalOpeners(tokens: Iterable<string>): MarkupOpener[] {
	const openers: MarkupOpener[] = [];
	const all = [...new Set(tokens)];
	for (const token of all) {
		if (all.some(other => other !== token && token.indexOf(other) > 0)) continue;
		const [first = ""] = token;
		openers.push({ head: escapeRegex(first), tail: escapeRegex(token.slice(first.length)) });
	}
	return openers;
}
