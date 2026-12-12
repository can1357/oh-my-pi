/**
 * Top-level sections of a system prompt, for telling a model which parts of the prompt it was first sent have
 * changed. A section is a top-level XML-style tag (a line opening `<name …>` through the line that ends with its
 * `</name>`), a Markdown heading with its text up to the next heading or tag, or a block's text before the first
 * of either. Nothing inside a tag or a fenced code block is split.
 */

export interface PromptSection {
	/** The heading line or `<tag>`; empty for a block's text before its first heading or tag. */
	name: string;
	/** 1 for the prompt's first section of this name, 2 for the second, and so on. */
	ordinal: number;
	text: string;
}

/** A section whose text changed; `text` is absent when the section is gone. */
export interface PromptSectionChange {
	name: string;
	ordinal: number;
	text?: string;
}

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const HEADING = /^#{1,6}\s+\S/;
const TAG_OPEN = /^<([a-z][\w-]*)(?:\s[^<>]*)?>/;

/** The sections of `blocks`, a system prompt's blocks, in prompt order. */
export function promptSections(blocks: readonly string[]): PromptSection[] {
	const sections: PromptSection[] = [];
	const seen = new Map<string, number>();
	const add = (name: string, lines: readonly string[]): void => {
		const text = lines.join("\n").trim();
		if (!text) return;
		const ordinal = (seen.get(name) ?? 0) + 1;
		seen.set(name, ordinal);
		sections.push({ name, ordinal, text });
	};
	for (const block of blocks) {
		const lines = block.split("\n");
		let name = "";
		let start = 0;
		let fence: string | undefined;
		for (let index = 0; index < lines.length; index++) {
			const line = lines[index];
			const fenced = FENCE.exec(line);
			if (fenced) {
				if (fence === undefined) fence = fenced[1];
				else if (fenced[1].startsWith(fence) && !fenced[2].trim()) fence = undefined;
				continue;
			}
			if (fence !== undefined) continue;
			const tag = TAG_OPEN.exec(line)?.[1];
			if (tag) {
				const close = `</${tag}>`;
				let end = index;
				while (end < lines.length && !lines[end].trimEnd().endsWith(close)) end++;
				if (end < lines.length) {
					add(name, lines.slice(start, index));
					add(`<${tag}>`, lines.slice(index, end + 1));
					name = "";
					start = end + 1;
					index = end;
					continue;
				}
			}
			if (HEADING.test(line)) {
				add(name, lines.slice(start, index));
				name = line.trim();
				start = index;
			}
		}
		add(name, lines.slice(start));
	}
	return sections;
}

/** The key a section keeps while its text changes: its name and which occurrence of that name it is. */
export function promptSectionKey(section: Pick<PromptSection, "name" | "ordinal">): string {
	return `${section.ordinal}\u0000${section.name}`;
}

/** The sections of `current` whose text differs from `earlier`, then the sections of `earlier` it lacks. */
export function diffPromptSections(
	earlier: Iterable<PromptSection>,
	current: readonly PromptSection[],
): PromptSectionChange[] {
	const before = new Map(Array.from(earlier, section => [promptSectionKey(section), section]));
	const changes: PromptSectionChange[] = [];
	for (const section of current) {
		const key = promptSectionKey(section);
		const was = before.get(key);
		before.delete(key);
		if (was?.text !== section.text) changes.push(section);
	}
	for (const { name, ordinal } of before.values()) changes.push({ name, ordinal });
	return changes;
}
