#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import {
	appendSubsectionLines,
	type ChangelogDocument,
	collectReleasedItemKeys,
	getOrCreateSubsection,
	getOrCreateUnreleasedSection,
	itemTextKey,
	lineRangeSet,
	normalizeSection,
	numberedText,
	parseChangelog,
	parseItems,
	type ReleaseSection,
	reindexLines,
	type Subsection,
	spliceUnreleasedSection,
	splitArchiveFooter,
	syntheticLines,
	trimBlankLines,
} from "./fix-changelogs";

export const MERGE_DRIVER_NAME = "Keep-a-Changelog semantic merge driver";
export const MERGE_DRIVER_CMD =
	'sh -c \'if command -v bun >/dev/null 2>&1 && [ -f scripts/merge-changelog.ts ]; then exec bun scripts/merge-changelog.ts "$@"; else exec git merge-file -L ours -L base -L theirs --marker-size "$4" "$2" "$1" "$3"; fi\' merge-changelog %O %A %B %L %P';
export const CHANGELOG_ATTRIBUTES_LINE = "packages/*/CHANGELOG.md merge=changelog";

export type MergeChangelogResult =
	| { status: "merged"; content: string }
	| { status: "fallback"; reason: string; semantic?: boolean };

interface ChangelogEntry {
	category: string;
	key: string;
	lines: string[];
}

interface ReleasedDiffAnalysis {
	changedReleases: boolean;
	misplacedAdditions: ChangelogEntry[];
}

interface InCategoryReplacement {
	category: string;
	oldKey: string;
	newEntry: ChangelogEntry;
}

interface UnreleasedDelta {
	leadingLines: string[];
	leadingChanged: boolean;
	added: ChangelogEntry[];
	removed: ChangelogEntry[];
	replacements: InCategoryReplacement[];
	addedCategories: Set<string>;
}

const CONFLICT_MARKER_RE = /^(?:<{7,} |={7,}$|>{7,} )/m;

function compositeKey(category: string, key: string): string {
	return `${category}\0${key}`;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
	if (left.size !== right.size) return false;
	for (const value of left) {
		if (!right.has(value)) return false;
	}
	return true;
}

function sameCategoryDelta(left: UnreleasedDelta, right: UnreleasedDelta, category: string): boolean {
	const leftRemoved = new Set(left.removed.filter(entry => entry.category === category).map(entry => entry.key));
	const rightRemoved = new Set(right.removed.filter(entry => entry.category === category).map(entry => entry.key));
	if (!setsEqual(leftRemoved, rightRemoved)) return false;

	const leftAdded = new Set(left.added.filter(entry => entry.category === category).map(entry => entry.key));
	const rightAdded = new Set(right.added.filter(entry => entry.category === category).map(entry => entry.key));
	return setsEqual(leftAdded, rightAdded);
}

function collectSubsectionAnalysis(subsections: readonly Subsection[]): {
	nonBulletLines: string[];
	items: Array<{ key: string; lines: string[] }>;
} {
	const nonBulletLines: string[] = [];
	const items: Array<{ key: string; lines: string[] }> = [];

	for (const subsection of subsections) {
		const indexed = reindexLines(subsection.lines);
		const parsed = parseItems(indexed);
		const itemLineNumbers = lineRangeSet(parsed);
		for (const item of parsed) {
			items.push({ key: itemTextKey(item.lines), lines: item.lines });
		}
		for (const line of indexed) {
			if (!itemLineNumbers.has(line.lineNumber) && line.text.trim() !== "") {
				nonBulletLines.push(line.text);
			}
		}
	}

	return { nonBulletLines, items };
}

function groupSubsectionsByTitle(section: ReleaseSection): Map<string, Subsection[]> {
	const byTitle = new Map<string, Subsection[]>();
	for (const subsection of section.subsections) {
		const list = byTitle.get(subsection.title);
		if (list) {
			list.push(subsection);
		} else {
			byTitle.set(subsection.title, [subsection]);
		}
	}
	return byTitle;
}

function hasUnreleasedNonBulletChange(baseDoc: ChangelogDocument, sideDoc: ChangelogDocument): boolean {
	const baseUnreleased = baseDoc.sections.find(section => section.title === "Unreleased");
	const sideUnreleased = sideDoc.sections.find(section => section.title === "Unreleased");

	const baseByTitle = baseUnreleased ? groupSubsectionsByTitle(baseUnreleased) : new Map<string, Subsection[]>();
	const sideByTitle = sideUnreleased ? groupSubsectionsByTitle(sideUnreleased) : new Map<string, Subsection[]>();

	const allTitles = new Set([...baseByTitle.keys(), ...sideByTitle.keys()]);
	for (const title of allTitles) {
		const baseNonBullet = collectSubsectionAnalysis(baseByTitle.get(title) ?? []).nonBulletLines;
		const sideNonBullet = collectSubsectionAnalysis(sideByTitle.get(title) ?? []).nonBulletLines;
		if (!arraysEqual(baseNonBullet, sideNonBullet)) {
			return true;
		}
	}
	return false;
}

function haveIdenticalReleases(
	leftArchive: string | undefined,
	leftDoc: ChangelogDocument,
	rightArchive: string | undefined,
	rightDoc: ChangelogDocument,
): boolean {
	if (leftArchive !== rightArchive) return false;
	const leftReleased = leftDoc.sections.filter(section => section.title !== "Unreleased");
	const rightReleased = rightDoc.sections.filter(section => section.title !== "Unreleased");
	if (leftReleased.length !== rightReleased.length) return false;

	for (let i = 0; i < leftReleased.length; i++) {
		const leftSec = leftReleased[i]!;
		const rightSec = rightReleased[i]!;
		if (leftSec.heading !== rightSec.heading) return false;
		if (
			!arraysEqual(
				trimBlankLines(numberedText(leftSec.leadingLines)),
				trimBlankLines(numberedText(rightSec.leadingLines)),
			)
		) {
			return false;
		}
		if (leftSec.subsections.length !== rightSec.subsections.length) return false;
		for (let j = 0; j < leftSec.subsections.length; j++) {
			const leftSub = leftSec.subsections[j]!;
			const rightSub = rightSec.subsections[j]!;
			if (leftSub.title !== rightSub.title) return false;
			if (!arraysEqual(trimBlankLines(numberedText(leftSub.lines)), trimBlankLines(numberedText(rightSub.lines)))) {
				return false;
			}
		}
	}
	return true;
}

function analyzeReleasedDiff(
	baseDoc: ChangelogDocument,
	baseArchive: string | undefined,
	sideDoc: ChangelogDocument,
	sideArchive: string | undefined,
): ReleasedDiffAnalysis {
	if (baseArchive !== sideArchive) {
		return { changedReleases: true, misplacedAdditions: [] };
	}

	const baseReleased = baseDoc.sections.filter(section => section.title !== "Unreleased");
	const sideReleased = sideDoc.sections.filter(section => section.title !== "Unreleased");
	if (baseReleased.length !== sideReleased.length) {
		return { changedReleases: true, misplacedAdditions: [] };
	}

	const misplacedAdditions: ChangelogEntry[] = [];

	for (let i = 0; i < baseReleased.length; i++) {
		const baseSec = baseReleased[i]!;
		const sideSec = sideReleased[i]!;
		if (baseSec.title !== sideSec.title || baseSec.heading !== sideSec.heading) {
			return { changedReleases: true, misplacedAdditions: [] };
		}

		const baseLeading = trimBlankLines(numberedText(baseSec.leadingLines));
		const sideLeading = trimBlankLines(numberedText(sideSec.leadingLines));
		if (!arraysEqual(baseLeading, sideLeading)) {
			return { changedReleases: true, misplacedAdditions: [] };
		}

		const baseByTitle = groupSubsectionsByTitle(baseSec);
		const sideByTitle = groupSubsectionsByTitle(sideSec);

		for (const [title, baseSubs] of baseByTitle) {
			const sideSubs = sideByTitle.get(title);
			if (!sideSubs) {
				return { changedReleases: true, misplacedAdditions: [] };
			}

			const baseAnalysis = collectSubsectionAnalysis(baseSubs);
			const sideAnalysis = collectSubsectionAnalysis(sideSubs);
			if (!arraysEqual(baseAnalysis.nonBulletLines, sideAnalysis.nonBulletLines)) {
				return { changedReleases: true, misplacedAdditions: [] };
			}

			let sideIndex = 0;
			for (const baseItem of baseAnalysis.items) {
				while (sideIndex < sideAnalysis.items.length && sideAnalysis.items[sideIndex]!.key !== baseItem.key) {
					const extra = sideAnalysis.items[sideIndex]!;
					misplacedAdditions.push({ category: title, key: extra.key, lines: extra.lines });
					sideIndex++;
				}
				if (sideIndex >= sideAnalysis.items.length) {
					return { changedReleases: true, misplacedAdditions: [] };
				}
				sideIndex++;
			}
			while (sideIndex < sideAnalysis.items.length) {
				const extra = sideAnalysis.items[sideIndex]!;
				misplacedAdditions.push({ category: title, key: extra.key, lines: extra.lines });
				sideIndex++;
			}
		}

		for (const [title, sideSubs] of sideByTitle) {
			if (baseByTitle.has(title)) continue;
			const sideAnalysis = collectSubsectionAnalysis(sideSubs);
			if (sideAnalysis.nonBulletLines.length > 0) {
				return { changedReleases: true, misplacedAdditions: [] };
			}
			for (const extra of sideAnalysis.items) {
				misplacedAdditions.push({ category: title, key: extra.key, lines: extra.lines });
			}
		}
	}

	return { changedReleases: false, misplacedAdditions };
}

function extractUnreleasedEntries(section: ReleaseSection | undefined): ChangelogEntry[] {
	if (!section) return [];
	const entries: ChangelogEntry[] = [];
	const seen = new Set<string>();
	for (const subsection of section.subsections) {
		for (const item of parseItems(subsection.lines)) {
			const key = itemTextKey(item.lines);
			const composite = compositeKey(subsection.title, key);
			if (seen.has(composite)) continue;
			seen.add(composite);
			entries.push({ category: subsection.title, key, lines: item.lines });
		}
	}
	return entries;
}

function computeUnreleasedDelta(
	baseDoc: ChangelogDocument,
	sideDoc: ChangelogDocument,
	misplacedAdditions: readonly ChangelogEntry[],
	releasedKeysToIgnore: ReadonlySet<string> = new Set<string>(),
): UnreleasedDelta {
	const baseUnreleased = baseDoc.sections.find(section => section.title === "Unreleased");
	const sideUnreleased = sideDoc.sections.find(section => section.title === "Unreleased");

	const baseLeading = trimBlankLines(numberedText(baseUnreleased?.leadingLines ?? []));
	const sideLeading = trimBlankLines(numberedText(sideUnreleased?.leadingLines ?? []));
	const leadingChanged = !arraysEqual(baseLeading, sideLeading);

	const baseEntries = extractUnreleasedEntries(baseUnreleased);
	const sideEntries = extractUnreleasedEntries(sideUnreleased);

	const baseComposite = new Set(baseEntries.map(entry => compositeKey(entry.category, entry.key)));
	const sideComposite = new Set(sideEntries.map(entry => compositeKey(entry.category, entry.key)));
	const baseKeys = new Set(baseEntries.map(entry => entry.key));
	const misplacedKeys = new Set(misplacedAdditions.map(entry => entry.key));

	const added: ChangelogEntry[] = [];
	for (const entry of sideEntries) {
		if (!baseComposite.has(compositeKey(entry.category, entry.key))) {
			added.push(entry);
		}
	}

	if (misplacedAdditions.length > 0) {
		const sideKeys = new Set(sideEntries.map(entry => entry.key));
		for (const misplaced of misplacedAdditions) {
			if (sideKeys.has(misplaced.key) || baseKeys.has(misplaced.key)) continue;
			sideKeys.add(misplaced.key);
			added.push(misplaced);
		}
	}

	const removed = baseEntries.filter(
		entry =>
			!sideComposite.has(compositeKey(entry.category, entry.key)) &&
			!misplacedKeys.has(entry.key) &&
			!releasedKeysToIgnore.has(entry.key),
	);

	const addedByCategory = new Map<string, ChangelogEntry[]>();
	for (const entry of added) {
		const list = addedByCategory.get(entry.category);
		if (list) list.push(entry);
		else addedByCategory.set(entry.category, [entry]);
	}

	const removedByCategory = new Map<string, ChangelogEntry[]>();
	for (const entry of removed) {
		const list = removedByCategory.get(entry.category);
		if (list) list.push(entry);
		else removedByCategory.set(entry.category, [entry]);
	}

	// Heuristic: when a category has exactly one removed and one added bullet, treat it as a 1:1 replacement/reword.
	const replacements: InCategoryReplacement[] = [];
	for (const [category, catRemoved] of removedByCategory) {
		const catAdded = addedByCategory.get(category);
		if (catRemoved.length === 1 && catAdded && catAdded.length === 1 && catRemoved[0]!.key !== catAdded[0]!.key) {
			replacements.push({
				category,
				oldKey: catRemoved[0]!.key,
				newEntry: catAdded[0]!,
			});
		}
	}

	const addedCategories = new Set(addedByCategory.keys());
	return {
		leadingLines: sideLeading,
		leadingChanged,
		added,
		removed,
		replacements,
		addedCategories,
	};
}

function replaceItemInCategory(
	unreleased: ReleaseSection,
	category: string,
	oldKey: string,
	newLines: readonly string[] | undefined,
): number {
	const replacement = newLines ? trimBlankLines(newLines) : undefined;
	let replacedFirst = false;
	let removedCount = 0;

	for (const subsection of unreleased.subsections) {
		if (subsection.title !== category) continue;
		const indexed = reindexLines(subsection.lines);
		const items = parseItems(indexed);
		const matches = items.filter(item => itemTextKey(item.lines) === oldKey);
		if (matches.length === 0) continue;

		const nextLines: string[] = [];
		let pos = 0;
		for (const match of matches) {
			for (let i = pos; i < match.startLine - 1; i++) {
				nextLines.push(indexed[i]!.text);
			}
			if (replacement !== undefined && !replacedFirst) {
				nextLines.push(...replacement);
				replacedFirst = true;
			}
			pos = match.endLine;
			removedCount++;
		}
		for (let i = pos; i < indexed.length; i++) {
			nextLines.push(indexed[i]!.text);
		}
		subsection.lines = syntheticLines(nextLines);
	}

	return removedCount;
}

function removeItemInCategory(unreleased: ReleaseSection, category: string, key: string): number {
	return replaceItemInCategory(unreleased, category, key, undefined);
}

function collectSectionItemKeyCounts(section: ReleaseSection): Map<string, number> {
	const counts = new Map<string, number>();
	for (const subsection of section.subsections) {
		for (const item of parseItems(subsection.lines)) {
			const key = itemTextKey(item.lines);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
	}
	return counts;
}

function decrementKeyCount(counts: Map<string, number>, key: string, amount: number): void {
	const remaining = (counts.get(key) ?? 0) - amount;
	if (remaining <= 0) {
		counts.delete(key);
	} else {
		counts.set(key, remaining);
	}
}

function applyDeltaToUnreleased(
	unreleased: ReleaseSection,
	releasedKeys: ReadonlySet<string>,
	delta: UnreleasedDelta,
	mode: "release-trunk" | "unreleased-merge",
): MergeChangelogResult | undefined {
	if (delta.leadingChanged) {
		unreleased.leadingLines = syntheticLines(delta.leadingLines);
	}
	const unreleasedKeyCounts = collectSectionItemKeyCounts(unreleased);

	const handledRemovedComposites = new Set<string>();
	const handledAddedComposites = new Set<string>();
	for (const replacement of delta.replacements) {
		handledRemovedComposites.add(compositeKey(replacement.category, replacement.oldKey));
		handledAddedComposites.add(compositeKey(replacement.newEntry.category, replacement.newEntry.key));
	}

	for (const rem of delta.removed) {
		if (handledRemovedComposites.has(compositeKey(rem.category, rem.key))) continue;
		const removedCount = removeItemInCategory(unreleased, rem.category, rem.key);
		if (removedCount > 0) {
			decrementKeyCount(unreleasedKeyCounts, rem.key, removedCount);
		} else if (mode === "release-trunk") {
			if (releasedKeys.has(rem.key)) {
				return {
					status: "fallback",
					reason: "incoming modifies or removes an already-released entry",
					semantic: true,
				};
			}
			if (delta.addedCategories.has(rem.category)) {
				return {
					status: "fallback",
					reason: "conflicting edit against rewritten unreleased section",
					semantic: true,
				};
			}
		}
	}

	const pendingRemovalCounts = new Map<string, number>();
	const countedReplacementTargets = new Set<string>();
	for (const replacement of delta.replacements) {
		const targetComposite = compositeKey(replacement.category, replacement.oldKey);
		if (countedReplacementTargets.has(targetComposite)) continue;
		countedReplacementTargets.add(targetComposite);
		let count = 0;
		for (const subsection of unreleased.subsections) {
			if (subsection.title !== replacement.category) continue;
			for (const item of parseItems(subsection.lines)) {
				if (itemTextKey(item.lines) === replacement.oldKey) {
					count++;
				}
			}
		}
		if (count > 0) {
			pendingRemovalCounts.set(replacement.oldKey, (pendingRemovalCounts.get(replacement.oldKey) ?? 0) + count);
		}
	}

	for (const replacement of delta.replacements) {
		const { category, oldKey, newEntry } = replacement;
		const survivingCount =
			(unreleasedKeyCounts.get(newEntry.key) ?? 0) - (pendingRemovalCounts.get(newEntry.key) ?? 0);
		const alreadyExists = survivingCount > 0 || releasedKeys.has(newEntry.key);
		const replacedCount = replaceItemInCategory(
			unreleased,
			category,
			oldKey,
			alreadyExists ? undefined : newEntry.lines,
		);
		if (replacedCount > 0) {
			decrementKeyCount(unreleasedKeyCounts, oldKey, replacedCount);
			decrementKeyCount(pendingRemovalCounts, oldKey, replacedCount);
			if (!alreadyExists) {
				unreleasedKeyCounts.set(newEntry.key, (unreleasedKeyCounts.get(newEntry.key) ?? 0) + 1);
			}
		} else if (mode === "release-trunk") {
			if (releasedKeys.has(oldKey)) {
				return {
					status: "fallback",
					reason: "incoming modifies or removes an already-released entry",
					semantic: true,
				};
			}
			return {
				status: "fallback",
				reason: "conflicting edit against rewritten unreleased section",
				semantic: true,
			};
		}
	}

	for (const add of delta.added) {
		if (handledAddedComposites.has(compositeKey(add.category, add.key))) continue;
		if ((unreleasedKeyCounts.get(add.key) ?? 0) > 0 || releasedKeys.has(add.key)) continue;
		appendSubsectionLines(getOrCreateSubsection(unreleased, add.category), add.lines);
		unreleasedKeyCounts.set(add.key, (unreleasedKeyCounts.get(add.key) ?? 0) + 1);
	}

	return undefined;
}

export function mergeChangelogContent(base: string, ours: string, theirs: string): MergeChangelogResult {
	if (ours === theirs) {
		return { status: "merged", content: ours };
	}

	if (CONFLICT_MARKER_RE.test(base) || CONFLICT_MARKER_RE.test(ours) || CONFLICT_MARKER_RE.test(theirs)) {
		return { status: "fallback", reason: "existing conflict markers" };
	}

	const baseSplit = splitArchiveFooter(base);
	const oursSplit = splitArchiveFooter(ours);
	const theirsSplit = splitArchiveFooter(theirs);

	const baseDoc = parseChangelog(baseSplit.body);
	const oursDoc = parseChangelog(oursSplit.body);
	const theirsDoc = parseChangelog(theirsSplit.body);

	if (baseDoc.sections.length === 0 && oursDoc.sections.length === 0 && theirsDoc.sections.length === 0) {
		return { status: "fallback", reason: "no changelog headings" };
	}

	if (
		baseDoc.sections.filter(section => section.title === "Unreleased").length > 1 ||
		oursDoc.sections.filter(section => section.title === "Unreleased").length > 1 ||
		theirsDoc.sections.filter(section => section.title === "Unreleased").length > 1
	) {
		return { status: "fallback", reason: "duplicate Unreleased headings" };
	}

	if (hasUnreleasedNonBulletChange(baseDoc, oursDoc) || hasUnreleasedNonBulletChange(baseDoc, theirsDoc)) {
		return { status: "fallback", reason: "non-bullet content modified in unreleased subsection" };
	}

	const basePrefix = trimBlankLines(numberedText(baseDoc.prefixLines));
	const oursPrefix = trimBlankLines(numberedText(oursDoc.prefixLines));
	const theirsPrefix = trimBlankLines(numberedText(theirsDoc.prefixLines));
	const oursPrefixChanged = !arraysEqual(basePrefix, oursPrefix);
	const theirsPrefixChanged = !arraysEqual(basePrefix, theirsPrefix);
	if (oursPrefixChanged && theirsPrefixChanged && !arraysEqual(oursPrefix, theirsPrefix)) {
		return { status: "fallback", reason: "conflicting changelog prefix edits", semantic: true };
	}
	const prefixLinesOverride =
		theirsPrefixChanged && !oursPrefixChanged
			? numberedText(theirsDoc.prefixLines)
			: oursPrefixChanged
				? numberedText(oursDoc.prefixLines)
				: undefined;

	const oursRel = analyzeReleasedDiff(baseDoc, baseSplit.archiveLink, oursDoc, oursSplit.archiveLink);
	const theirsRel = analyzeReleasedDiff(baseDoc, baseSplit.archiveLink, theirsDoc, theirsSplit.archiveLink);

	const bothChangedIdenticalReleases =
		oursRel.changedReleases &&
		theirsRel.changedReleases &&
		haveIdenticalReleases(oursSplit.archiveLink, oursDoc, theirsSplit.archiveLink, theirsDoc);

	if (oursRel.changedReleases && theirsRel.changedReleases && !bothChangedIdenticalReleases) {
		return { status: "fallback", reason: "both sides modified released sections", semantic: true };
	}

	const identicalReleaseKeys = new Set<string>();
	if (bothChangedIdenticalReleases) {
		const baseReleaseTitles = new Set(
			baseDoc.sections.filter(section => section.title !== "Unreleased").map(section => section.title),
		);
		const baseReleasedKeys = collectReleasedItemKeys(baseDoc);
		for (const section of oursDoc.sections) {
			if (section.title === "Unreleased") continue;
			const isNewRelease = !baseReleaseTitles.has(section.title);
			for (const key of collectSectionItemKeyCounts(section).keys()) {
				if (isNewRelease || !baseReleasedKeys.has(key)) {
					identicalReleaseKeys.add(key);
				}
			}
		}
	}
	const oursDelta = computeUnreleasedDelta(baseDoc, oursDoc, oursRel.misplacedAdditions, identicalReleaseKeys);
	const theirsDelta = computeUnreleasedDelta(baseDoc, theirsDoc, theirsRel.misplacedAdditions, identicalReleaseKeys);

	if (
		oursDelta.leadingChanged &&
		theirsDelta.leadingChanged &&
		!arraysEqual(oursDelta.leadingLines, theirsDelta.leadingLines)
	) {
		return { status: "fallback", reason: "conflicting unreleased leading text", semantic: true };
	}

	// Check for overlapping removals/edits across all merge modes (including release-trunk).
	const oursAddedKeys = new Set(oursDelta.added.map(entry => entry.key));
	const theirsAddedKeys = new Set(theirsDelta.added.map(entry => entry.key));
	const theirsRemovedByComposite = new Map(
		theirsDelta.removed.map(entry => [compositeKey(entry.category, entry.key), entry]),
	);
	for (const oursRem of oursDelta.removed) {
		const theirsRem = theirsRemovedByComposite.get(compositeKey(oursRem.category, oursRem.key));
		if (!theirsRem) continue;

		const oursIsPureDelete = !oursDelta.addedCategories.has(oursRem.category) && !oursAddedKeys.has(oursRem.key);
		const theirsIsPureDelete =
			!theirsDelta.addedCategories.has(theirsRem.category) && !theirsAddedKeys.has(theirsRem.key);
		if (oursIsPureDelete && theirsIsPureDelete) continue;

		const oursRepl = oursDelta.replacements.find(
			repl => repl.category === oursRem.category && repl.oldKey === oursRem.key,
		);
		const theirsRepl = theirsDelta.replacements.find(
			repl => repl.category === theirsRem.category && repl.oldKey === theirsRem.key,
		);
		if (oursRepl && theirsRepl && oursRepl.newEntry.key === theirsRepl.newEntry.key) {
			continue;
		}

		if (sameCategoryDelta(oursDelta, theirsDelta, oursRem.category)) {
			continue;
		}

		return { status: "fallback", reason: "both sides modified the same unreleased entry", semantic: true };
	}

	if (oursRel.changedReleases && !bothChangedIdenticalReleases) {
		const trunkUnreleased = getOrCreateUnreleasedSection(oursDoc);
		const failure = applyDeltaToUnreleased(
			trunkUnreleased,
			collectReleasedItemKeys(oursDoc),
			theirsDelta,
			"release-trunk",
		);
		if (failure) return failure;
		normalizeSection(trunkUnreleased);
		return {
			status: "merged",
			content: spliceUnreleasedSection(ours, trunkUnreleased, undefined, prefixLinesOverride),
		};
	}

	if (theirsRel.changedReleases && !bothChangedIdenticalReleases) {
		const trunkUnreleased = getOrCreateUnreleasedSection(theirsDoc);
		const failure = applyDeltaToUnreleased(
			trunkUnreleased,
			collectReleasedItemKeys(theirsDoc),
			oursDelta,
			"release-trunk",
		);
		if (failure) return failure;
		normalizeSection(trunkUnreleased);
		return {
			status: "merged",
			content: spliceUnreleasedSection(theirs, trunkUnreleased, undefined, prefixLinesOverride),
		};
	}

	// Use `base` as the released tail only when `ours` had poisoned bullets in released sections;
	// if only `theirs` was poisoned, `ours` has a clean tail and may have a modified prefix.
	const oursHasMisplaced = !bothChangedIdenticalReleases && oursRel.misplacedAdditions.length > 0;
	const trunkRawForTail = oursHasMisplaced ? base : ours;
	const releasedKeys = collectReleasedItemKeys(oursHasMisplaced ? baseDoc : oursDoc);
	const mergedUnreleased = getOrCreateUnreleasedSection(oursDoc);

	if (!bothChangedIdenticalReleases) {
		const mergedKeys = collectSectionItemKeyCounts(mergedUnreleased);
		for (const misplaced of oursRel.misplacedAdditions) {
			if ((mergedKeys.get(misplaced.key) ?? 0) > 0 || releasedKeys.has(misplaced.key)) continue;
			appendSubsectionLines(getOrCreateSubsection(mergedUnreleased, misplaced.category), misplaced.lines);
			mergedKeys.set(misplaced.key, 1);
		}
	}

	const failure = applyDeltaToUnreleased(mergedUnreleased, releasedKeys, theirsDelta, "unreleased-merge");
	if (failure) return failure;

	normalizeSection(mergedUnreleased);
	return {
		status: "merged",
		content: spliceUnreleasedSection(trunkRawForTail, mergedUnreleased, undefined, prefixLinesOverride),
	};
}

function hasChangelogAttributeRule(content: string): boolean {
	for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const tokens = trimmed.split(/\s+/);
		if (tokens[0] === "packages/*/CHANGELOG.md" && tokens.includes("merge=changelog")) {
			return true;
		}
	}
	return false;
}

async function readAttributesFile(filePath: string): Promise<{ existed: boolean; content: string }> {
	try {
		return { existed: true, content: await fs.readFile(filePath, "utf8") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { existed: false, content: "" };
		}
		throw error;
	}
}

async function appendChangelogAttributeRule(attributesPath: string, existing: string): Promise<void> {
	await fs.mkdir(path.dirname(attributesPath), { recursive: true });
	const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	await fs.writeFile(attributesPath, `${existing}${separator}${CHANGELOG_ATTRIBUTES_LINE}\n`, "utf8");
}

// Temporarily ensures `<git-common-dir>/info/attributes` activates `merge=changelog`
// for `packages/*/CHANGELOG.md` (overriding `.gitattributes`'s `merge=union` default)
// for the duration of `fn`, restoring the original state afterwards.
export async function withChangelogMergeAttributes<T>(fn: () => Promise<T>): Promise<T> {
	const check = await $`git rev-parse --git-common-dir`.quiet().nothrow();
	if (check.exitCode !== 0) {
		return fn();
	}
	const gitCommonDir = path.resolve(process.cwd(), check.stdout.toString().trim());
	const attributesPath = path.join(gitCommonDir, "info", "attributes");
	const { existed, content } = await readAttributesFile(attributesPath);
	if (hasChangelogAttributeRule(content)) {
		return fn();
	}
	await appendChangelogAttributeRule(attributesPath, content);
	try {
		return await fn();
	} finally {
		if (existed) {
			await fs.writeFile(attributesPath, content, "utf8");
		} else {
			await fs.rm(attributesPath, { force: true });
		}
	}
}

async function installMergeDriver(ifGitRepo: boolean): Promise<number> {
	const check = await $`git rev-parse --git-common-dir`.quiet().nothrow();
	if (check.exitCode !== 0) {
		if (ifGitRepo) {
			console.log("Not in a git repository; skipping merge.changelog driver configuration.");
			return 0;
		}
		console.error("Error: not in a git repository.");
		return 1;
	}

	const setName = await $`git config --local merge.changelog.name ${MERGE_DRIVER_NAME}`.quiet().nothrow();
	if (setName.exitCode !== 0) {
		console.error(`Failed to set git config merge.changelog.name: ${setName.stderr.toString().trim()}`);
		return 1;
	}

	const setDriver = await $`git config --local merge.changelog.driver ${MERGE_DRIVER_CMD}`.quiet().nothrow();
	if (setDriver.exitCode !== 0) {
		console.error(`Failed to set git config merge.changelog.driver: ${setDriver.stderr.toString().trim()}`);
		return 1;
	}

	const gitCommonDir = path.resolve(process.cwd(), check.stdout.toString().trim());
	const attributesPath = path.join(gitCommonDir, "info", "attributes");
	const { content } = await readAttributesFile(attributesPath);
	if (!hasChangelogAttributeRule(content)) {
		await appendChangelogAttributeRule(attributesPath, content);
	}

	console.log(`Configured git merge.changelog driver: ${MERGE_DRIVER_CMD}`);
	return 0;
}

function usage(): string {
	return [
		"Usage: bun scripts/merge-changelog.ts <base> <ours> <theirs> [markerSize] [pathname]",
		"       bun scripts/merge-changelog.ts --install [--if-git-repo]",
	].join("\n");
}

async function runFallbackMergeFile(
	oursPath: string,
	basePath: string,
	theirsPath: string,
	markerSize: string | undefined,
): Promise<number> {
	const markerArgs = markerSize && /^[1-9]\d*$/.test(markerSize) ? ["--marker-size", markerSize] : [];
	const result = await $`git merge-file -L ours -L base -L theirs ${markerArgs} ${oursPath} ${basePath} ${theirsPath}`
		.quiet()
		.nothrow();
	if (result.exitCode === 0) return 0;
	if (result.exitCode >= 1 && result.exitCode < 128) return 1;
	const stderr = result.stderr.toString().trim();
	if (stderr.length > 0) {
		process.stderr.write(`${stderr}\n`);
	}
	return result.exitCode < 0 ? 128 : result.exitCode;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);

	if (args.includes("-h") || args.includes("--help")) {
		console.log(usage());
		process.exit(0);
	}

	if (args.includes("--install")) {
		const unknownArgs = args.filter(arg => arg !== "--install" && arg !== "--if-git-repo");
		if (unknownArgs.length > 0) {
			console.error(`Unknown argument(s) for --install: ${unknownArgs.join(", ")}`);
			console.error(usage());
			process.exit(2);
		}
		const ifGitRepo = args.includes("--if-git-repo");
		process.exit(await installMergeDriver(ifGitRepo));
	}

	const [basePath, oursPath, theirsPath, markerSize, pathname] = args;
	if (!basePath || !oursPath || !theirsPath) {
		console.error(usage());
		process.exit(2);
	}

	let semanticConflictReason: string | undefined;
	try {
		const [base, ours, theirs] = await Promise.all([
			Bun.file(basePath).text(),
			Bun.file(oursPath).text(),
			Bun.file(theirsPath).text(),
		]);
		const merged = mergeChangelogContent(base, ours, theirs);
		if (merged.status === "merged") {
			await Bun.write(oursPath, merged.content);
			process.exit(0);
		}
		if (merged.semantic) {
			semanticConflictReason = merged.reason;
		}
	} catch {
		// Fall through to standard 3-way merge-file on any unexpected read/parse error.
	}

	const code = await runFallbackMergeFile(oursPath, basePath, theirsPath, markerSize);
	if (code === 0 && semanticConflictReason !== undefined) {
		process.stderr.write(
			`merge-changelog: ${semanticConflictReason} (${pathname ?? oursPath}); review and git add\n`,
		);
		process.exit(1);
	}
	process.exit(code);
}

if (import.meta.main) {
	await main();
}
