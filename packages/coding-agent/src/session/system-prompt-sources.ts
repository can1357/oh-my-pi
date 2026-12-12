import type { SystemPromptSource, SystemPromptSourceKind, SystemPromptSources } from "./context-usage";

/** What a rebased prompt's new or changed text is attributed to. */
export interface SystemPromptAuthor {
	readonly kind: SystemPromptSourceKind;
	readonly label: string;
	readonly path?: string;
}

/** Labels text that no recorded source accounts for. */
export const UNATTRIBUTED_PROMPT_TEXT: SystemPromptAuthor = { kind: "unattributed", label: "unattributed" };

/** Labels blocks an SDK `systemPrompt` option replaced or added. */
export const SDK_SYSTEM_PROMPT_AUTHOR: SystemPromptAuthor = { kind: "sdk", label: "SDK systemPrompt" };

/**
 * Sources for `next`, a prompt derived from the one `previous` describes.
 *
 * - A block found unchanged in `previous` (at the same index, else the first unused equal block) keeps its sources.
 * - A block holding several unused previous blocks verbatim, in order, each on whole lines (an extension that
 *   joined them), or one that shares no prefix or suffix with its predecessor (an extension that wrapped it), keeps
 *   their sources at their new offsets, and `author` labels the whole block under them.
 * - A block changed in place keeps the sources of its unchanged prefix and suffix (clipped to them when the change
 *   cuts across one of their edges) and the sources that enclose the change, and `author` labels the changed text.
 * - A block replaced whole, or new, is `author`'s alone.
 *
 * Sources come out ordered by block, then start, outer before inner: each block's first source covers it whole.
 */
export function rebaseSystemPromptSources(
	previous: SystemPromptSources | undefined,
	next: readonly string[],
	author: SystemPromptAuthor,
): SystemPromptSources {
	const previousBlocks = previous?.blocks ?? [];
	if (previous && previousBlocks.length === next.length && next.every((block, i) => block === previousBlocks[i])) {
		return previous;
	}
	const previousByBlock = new Map<number, SystemPromptSource[]>();
	for (const source of previous?.sources ?? []) {
		const list = previousByBlock.get(source.block);
		if (list) list.push(source);
		else previousByBlock.set(source.block, [source]);
	}
	const origins: (number | undefined)[] = next.map((block, i) => (previousBlocks[i] === block ? i : undefined));
	const used = new Set(origins.filter(origin => origin !== undefined));
	for (const [i, block] of next.entries()) {
		if (origins[i] !== undefined) continue;
		const moved = previousBlocks.findIndex((candidate, j) => !used.has(j) && candidate === block);
		if (moved < 0) continue;
		origins[i] = moved;
		used.add(moved);
	}

	const ids = new Set<string>();
	const sources: SystemPromptSource[] = [];
	const add = (source: Omit<SystemPromptSource, "id"> & { id?: string }) => {
		let id = source.id ?? `${source.kind}-${source.block}`;
		for (let n = 2; ids.has(id); n++) id = `${source.id ?? `${source.kind}-${source.block}`}-${n}`;
		ids.add(id);
		sources.push({ ...source, id });
	};
	const addAuthor = (block: number, start: number, end: number) => {
		add({ kind: author.kind, label: author.label, path: author.path, block, start, end });
	};
	const carry = (from: number, block: number, offset: number) => {
		for (const source of previousByBlock.get(from) ?? []) {
			add({ ...source, block, start: source.start + offset, end: source.end + offset });
		}
	};

	for (const [i, text] of next.entries()) {
		const origin = origins[i];
		if (origin !== undefined) {
			carry(origin, i, 0);
			continue;
		}
		const before = used.has(i) ? undefined : previousBlocks[i];
		const edit = before === undefined ? undefined : unchangedEdges(before, text);
		const joined = joinedBlocks(previousBlocks, used, text);
		if (joined.length > 1 || (joined.length === 1 && !edit)) {
			addAuthor(i, 0, text.length);
			for (const { block, offset } of joined) {
				used.add(block);
				carry(block, i, offset);
			}
			continue;
		}
		if (before === undefined || !edit) {
			addAuthor(i, 0, text.length);
			continue;
		}
		used.add(i);
		const { prefix, suffix } = edit;
		const delta = text.length - before.length;
		const changedEnd = before.length - suffix;
		for (const source of previousByBlock.get(i) ?? []) {
			const wholeBlock = source.start === 0 && source.end === before.length;
			if (!wholeBlock && source.end <= prefix) add({ ...source });
			else if (!wholeBlock && source.start >= changedEnd) {
				add({ ...source, start: source.start + delta, end: source.end + delta });
			} else if (source.start <= prefix && source.end >= changedEnd) add({ ...source, end: source.end + delta });
			// The change cuts across one edge: the part outside it is still this source's text.
			else if (source.start < prefix) add({ ...source, end: prefix });
			else if (source.end > changedEnd) add({ ...source, start: changedEnd + delta, end: source.end + delta });
		}
		if (prefix < text.length - suffix) addAuthor(i, prefix, text.length - suffix);
	}
	sources.sort((a, b) => a.block - b.block || a.start - b.start || b.end - a.end);
	return { blocks: next.slice(), sources };
}

/** Lengths of the common prefix and of the common suffix after it; undefined when both are empty. */
function unchangedEdges(before: string, text: string): { prefix: number; suffix: number } | undefined {
	const limit = Math.min(before.length, text.length);
	let prefix = 0;
	while (prefix < limit && before.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	while (
		suffix < limit - prefix &&
		before.charCodeAt(before.length - 1 - suffix) === text.charCodeAt(text.length - 1 - suffix)
	)
		suffix++;
	return prefix === 0 && suffix === 0 ? undefined : { prefix, suffix };
}

/** The non-empty previous blocks not yet claimed that `text` holds verbatim on whole lines, in order, without overlap. */
function joinedBlocks(
	previousBlocks: readonly string[],
	used: ReadonlySet<number>,
	text: string,
): { block: number; offset: number }[] {
	const joined: { block: number; offset: number }[] = [];
	let cursor = 0;
	for (const [block, candidate] of previousBlocks.entries()) {
		if (used.has(block) || !candidate) continue;
		const offset = indexOfWholeLines(text, candidate, cursor);
		if (offset < 0) continue;
		joined.push({ block, offset });
		cursor = offset + candidate.length;
	}
	return joined;
}

/**
 * First index at or after `from` where `text` holds `part` starting and ending on line boundaries, else -1.
 * Joining blocks puts a newline between them (prompt blocks are joined with "\n\n"), so a previous block found
 * mid-line, such as a one-word block inside a sentence, is a coincidence, not a joined block.
 */
function indexOfWholeLines(text: string, part: string, from: number): number {
	const startsLine = part.charCodeAt(0) === 10;
	const endsLine = part.charCodeAt(part.length - 1) === 10;
	for (let at = text.indexOf(part, from); at >= 0; at = text.indexOf(part, at + 1)) {
		const end = at + part.length;
		if (
			(startsLine || at === 0 || text.charCodeAt(at - 1) === 10) &&
			(endsLine || end === text.length || text.charCodeAt(end) === 10)
		) {
			return at;
		}
	}
	return -1;
}
