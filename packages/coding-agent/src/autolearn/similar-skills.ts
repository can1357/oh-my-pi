/**
 * Lexical near-duplicate detection for managed skills.
 *
 * A create is checked against every managed skill so the writing agent sees
 * the closest existing ones and chooses between updating one and confirming a
 * distinct skill. The score is a recall-oriented shortlist, not a verdict.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import similarSkillsHeldTemplate from "../prompts/tools/similar-skills-held.md" with { type: "text" };
import { listManagedSkills, type ManagedSkillEntry } from "./managed-skills";

/** Shortlist cap returned to the writing agent. */
export const MAX_SIMILAR_SKILLS = 5;

/** Pair score at which `/skills learned --similar` groups two skills. Higher than the create gate: a review list must stay readable. */
export const SIMILAR_GROUP_THRESHOLD = 0.45;

const STOP_WORDS: Record<string, true> = {
	use: true,
	when: true,
	the: true,
	and: true,
	for: true,
	with: true,
	via: true,
	from: true,
	into: true,
	this: true,
	that: true,
	are: true,
	not: true,
	its: true,
	your: true,
	you: true,
};

/** Diacritic-folded words of three or more characters, minus filler words. */
function words(text: string): Set<string> {
	const folded = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d");
	const out = new Set<string>();
	for (const word of folded.split(/[^a-z0-9]+/)) {
		if (word.length >= 3 && !STOP_WORDS[word]) out.add(word);
	}
	return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let shared = 0;
	for (const word of a) if (b.has(word)) shared++;
	return shared / (a.size + b.size - shared);
}

interface SkillWords {
	name: ReadonlySet<string>;
	all: ReadonlySet<string>;
}

function skillWords(name: string, description: string): SkillWords {
	const nameText = name.replace(/-/g, " ");
	return { name: words(nameText), all: words(`${nameText} ${description}`) };
}

/** Best of name-word and name+description-word overlap, in [0, 1]. */
function score(a: SkillWords, b: SkillWords): number {
	return Math.max(jaccard(a.name, b.name), jaccard(a.all, b.all));
}

export interface SimilarSkill {
	name: string;
	description: string;
	score: number;
}

/**
 * Managed skills scoring at least `threshold` against `name`/`description`,
 * best first, capped at {@link MAX_SIMILAR_SKILLS}. The skill named `name` itself is skipped.
 */
export function rankSimilarSkills(
	name: string,
	description: string,
	entries: readonly ManagedSkillEntry[],
	threshold: number,
): SimilarSkill[] {
	if (threshold <= 0) return [];
	const target = skillWords(name, description);
	return entries
		.filter(entry => entry.name !== name)
		.map(entry => ({
			name: entry.name,
			description: entry.description,
			score: score(target, skillWords(entry.name, entry.description)),
		}))
		.filter(candidate => candidate.score >= threshold)
		.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
		.slice(0, MAX_SIMILAR_SKILLS);
}

/** {@link rankSimilarSkills} over the managed skills on disk. */
export async function findSimilarManagedSkills(
	name: string,
	description: string,
	threshold: number,
): Promise<SimilarSkill[]> {
	if (threshold <= 0) return [];
	return rankSimilarSkills(name, description, await listManagedSkills(), threshold);
}

/**
 * Groups of two or more managed skills linked by pair scores at or above
 * `threshold` (transitively), largest group first; members sorted by name.
 */
export function groupSimilarSkills(
	entries: readonly ManagedSkillEntry[],
	threshold = SIMILAR_GROUP_THRESHOLD,
): ManagedSkillEntry[][] {
	const vectors = entries.map(entry => skillWords(entry.name, entry.description));
	const parent = entries.map((_, index) => index);
	const root = (index: number): number => {
		while (parent[index] !== index) {
			parent[index] = parent[parent[index]];
			index = parent[index];
		}
		return index;
	};
	for (let i = 0; i < entries.length; i++) {
		for (let j = i + 1; j < entries.length; j++) {
			if (score(vectors[i], vectors[j]) >= threshold) parent[root(i)] = root(j);
		}
	}
	const groups = new Map<number, ManagedSkillEntry[]>();
	for (let i = 0; i < entries.length; i++) {
		const key = root(i);
		const group = groups.get(key);
		if (group) group.push(entries[i]);
		else groups.set(key, [entries[i]]);
	}
	return [...groups.values()]
		.filter(group => group.length > 1)
		.map(group => group.sort((a, b) => a.name.localeCompare(b.name)))
		.sort((a, b) => b.length - a.length || a[0].name.localeCompare(b[0].name));
}

/** Model-facing result for a create held back by similar skills; `lesson` prefixes the `learn` memory outcome. */
export function renderSimilarSkillsHeld(name: string, similar: readonly SimilarSkill[], lesson?: string): string {
	return prompt.render(similarSkillsHeldTemplate, { name, similar, lesson }).trim();
}
