/**
 * Lexical near-duplicate detection for managed skills.
 *
 * A create is checked against every managed skill so the writing agent sees
 * the closest existing ones and chooses between updating one and confirming a
 * distinct skill. The score is a recall-oriented shortlist, not a verdict.
 * Words are weighted by rarity across the skills compared, so a project
 * prefix shared by many skills (`crm-v4-…`) adds little on its own.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import similarSkillsHeldTemplate from "../prompts/tools/similar-skills-held.md" with { type: "text" };
import { listManagedSkills, type ManagedSkillEntry } from "./managed-skills";

/** Shortlist cap returned to the writing agent. */
export const MAX_SIMILAR_SKILLS = 5;

/** Pair score at which `/skills learned --similar` groups two skills. Higher than the create gate: a review list must stay readable. */
export const SIMILAR_GROUP_THRESHOLD = 0.45;

const STOP_WORDS = new Set([
	"use",
	"when",
	"the",
	"and",
	"for",
	"with",
	"via",
	"from",
	"into",
	"this",
	"that",
	"are",
	"not",
	"its",
	"your",
	"you",
]);

/** Diacritic-folded words of three or more characters, minus filler words. */
function words(text: string): Set<string> {
	const folded = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d");
	const out = new Set<string>();
	for (const word of folded.split(/[^a-z0-9]+/)) {
		if (word.length >= 3 && !STOP_WORDS.has(word)) out.add(word);
	}
	return out;
}

/** Smoothed inverse document frequency: a word in every skill still weighs `log 2`, so tiny libraries keep matching. */
function rarityWeights(vectors: readonly SkillWords[]): Map<string, number> {
	const docs = new Map<string, number>();
	for (const vector of vectors) for (const word of vector.all) docs.set(word, (docs.get(word) ?? 0) + 1);
	const weights = new Map<string, number>();
	for (const [word, count] of docs) weights.set(word, Math.log(1 + vectors.length / count));
	return weights;
}

/** Weighted Jaccard; 0 unless at least `minShared` words are shared. */
function weightedJaccard(
	a: ReadonlySet<string>,
	b: ReadonlySet<string>,
	weights: Map<string, number>,
	minShared = 1,
): number {
	let shared = 0;
	let sharedCount = 0;
	let union = 0;
	for (const word of a) {
		const weight = weights.get(word) ?? 0;
		union += weight;
		if (b.has(word)) {
			shared += weight;
			sharedCount++;
		}
	}
	if (sharedCount < minShared) return 0;
	for (const word of b) if (!a.has(word)) union += weights.get(word) ?? 0;
	return union === 0 ? 0 : shared / union;
}

interface SkillWords {
	name: ReadonlySet<string>;
	all: ReadonlySet<string>;
}

function skillWords(name: string, description: string): SkillWords {
	const nameText = name.replace(/-/g, " ");
	return { name: words(nameText), all: words(`${nameText} ${description}`) };
}

/**
 * Best of name-word and name+description-word weighted overlap, in [0, 1].
 * Names are short, so one shared word (a project prefix in a small library) is not enough there.
 */
function score(a: SkillWords, b: SkillWords, weights: Map<string, number>): number {
	return Math.max(weightedJaccard(a.name, b.name, weights, 2), weightedJaccard(a.all, b.all, weights));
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
	const others = entries.filter(entry => entry.name !== name);
	const vectors = others.map(entry => skillWords(entry.name, entry.description));
	const weights = rarityWeights([...vectors, target]);
	return others
		.map((entry, index) => ({
			name: entry.name,
			description: entry.description,
			score: score(target, vectors[index], weights),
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
	const weights = rarityWeights(vectors);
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
			if (score(vectors[i], vectors[j], weights) >= threshold) parent[root(i)] = root(j);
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
