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
 * A block found unchanged in `previous` (at the same index, else the first unused equal block) keeps its
 * sources. A block changed in place keeps the sources of its unchanged prefix and suffix and the sources that
 * enclose the change, and `author` labels the changed text. A block replaced whole, or new, is `author`'s alone.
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

	for (const [i, text] of next.entries()) {
		const origin = origins[i];
		if (origin !== undefined) {
			for (const source of previousByBlock.get(origin) ?? []) add({ ...source, block: i });
			continue;
		}
		const before = used.has(i) ? undefined : previousBlocks[i];
		if (before === undefined) {
			addAuthor(i, 0, text.length);
			continue;
		}
		const limit = Math.min(before.length, text.length);
		let prefix = 0;
		while (prefix < limit && before.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
		let suffix = 0;
		while (
			suffix < limit - prefix &&
			before.charCodeAt(before.length - 1 - suffix) === text.charCodeAt(text.length - 1 - suffix)
		)
			suffix++;
		if (prefix === 0 && suffix === 0) {
			addAuthor(i, 0, text.length);
			continue;
		}
		const delta = text.length - before.length;
		const changedEnd = before.length - suffix;
		for (const source of previousByBlock.get(i) ?? []) {
			const wholeBlock = source.start === 0 && source.end === before.length;
			if (!wholeBlock && source.end <= prefix) add({ ...source });
			else if (!wholeBlock && source.start >= changedEnd) {
				add({ ...source, start: source.start + delta, end: source.end + delta });
			} else if (source.start <= prefix && source.end >= changedEnd) add({ ...source, end: source.end + delta });
		}
		if (prefix < text.length - suffix) addAuthor(i, prefix, text.length - suffix);
	}
	sources.sort((a, b) => a.block - b.block || a.start - b.start || b.end - a.end);
	return { blocks: next.slice(), sources };
}
