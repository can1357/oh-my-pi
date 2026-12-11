/**
 * Collapse older activity: which transcript blocks lie before the current turn.
 *
 * The current turn starts at the most recent user prompt. Everything above it
 * is older and may be folded into compact rows; the prompt and what follows it
 * (the turn being worked on, or the last finished one while idle) stay as they
 * are. A transcript without a prompt has nothing older.
 */

/**
 * The blocks before the last block `isPrompt` accepts, in order (none without a prompt). With
 * `lastTurnOnly`, only those from the prompt before it on: the turn that just became older (the
 * automatic rule folded the turns above it when they became older).
 */
export function olderBlocks<T>(
	blocks: readonly T[],
	isPrompt: (block: T) => boolean,
	options?: { readonly lastTurnOnly?: boolean },
): T[] {
	let last = blocks.length - 1;
	while (last >= 0 && !isPrompt(blocks[last]!)) last--;
	if (last <= 0) return [];
	if (!options?.lastTurnOnly) return blocks.slice(0, last);
	let previous = last - 1;
	while (previous > 0 && !isPrompt(blocks[previous]!)) previous--;
	return blocks.slice(previous, last);
}
