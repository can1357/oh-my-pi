#!/usr/bin/env bun

import { $ } from "bun";
import {
	appendSubsectionLines,
	type ChangelogDocument,
	collectReleasedItemKeys,
	collectSectionItemKeys,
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
export const MERGE_DRIVER_CMD = "bun scripts/merge-changelog.ts %O %A %B %L %P";

export type MergeChangelogResult = { status: "merged"; content: string } | { status: "fallback"; reason: string };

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

const CONFLICT_MARKER_RE = /^<{7} |^={7}$|^>{7} /m;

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

	const added: ChangelogEntry[] = [];
	for (const entry of sideEntries) {
		if (!baseComposite.has(compositeKey(entry.category, entry.key))) {
			added.push(entry);
		}
	}

	if (misplacedAdditions.length > 0) {
		const sideKeys = new Set(sideEntries.map(entry => entry.key));
		for (const misplaced of misplacedAdditions) {
			if (sideKeys.has(misplaced.key)) continue;
			sideKeys.add(misplaced.key);
			added.push(misplaced);
		}
	}

	const removed = baseEntries.filter(entry => !sideComposite.has(compositeKey(entry.category, entry.key)));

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
		if (catRemoved.length === 1 && catAdded && catAdded.length === 1) {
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
): boolean {
	for (const subsection of unreleased.subsections) {
		if (subsection.title !== category) continue;
		const indexed = reindexLines(subsection.lines);
		const items = parseItems(indexed);
		const target = items.find(item => itemTextKey(item.lines) === oldKey);
		if (!target) continue;

		const before = indexed.slice(0, target.startLine - 1).map(line => line.text);
		const after = indexed.slice(target.endLine).map(line => line.text);
		const replacement = newLines ? trimBlankLines(newLines) : [];
		subsection.lines = syntheticLines([...before, ...replacement, ...after]);
		return true;
	}
	return false;
}

function removeItemInCategory(unreleased: ReleaseSection, category: string, key: string): boolean {
	return replaceItemInCategory(unreleased, category, key, undefined);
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
	const unreleasedKeys = collectSectionItemKeys(unreleased);

	const handledRemovedComposites = new Set<string>();
	const handledAddedComposites = new Set<string>();

	for (const replacement of delta.replacements) {
		const { category, oldKey, newEntry } = replacement;
		handledRemovedComposites.add(compositeKey(category, oldKey));
		handledAddedComposites.add(compositeKey(newEntry.category, newEntry.key));

		const alreadyExists = unreleasedKeys.has(newEntry.key) || releasedKeys.has(newEntry.key);
		const replaced = replaceItemInCategory(unreleased, category, oldKey, alreadyExists ? undefined : newEntry.lines);
		if (replaced) {
			unreleasedKeys.delete(oldKey);
			if (!alreadyExists) {
				unreleasedKeys.add(newEntry.key);
			}
		} else if (mode === "release-trunk") {
			if (releasedKeys.has(oldKey)) {
				return { status: "fallback", reason: "incoming modifies or removes an already-released entry" };
			}
			return { status: "fallback", reason: "conflicting edit against rewritten unreleased section" };
		}
	}

	for (const rem of delta.removed) {
		if (handledRemovedComposites.has(compositeKey(rem.category, rem.key))) continue;
		const removed = removeItemInCategory(unreleased, rem.category, rem.key);
		if (removed) {
			unreleasedKeys.delete(rem.key);
		} else if (mode === "release-trunk") {
			if (releasedKeys.has(rem.key)) {
				return { status: "fallback", reason: "incoming modifies or removes an already-released entry" };
			}
			if (delta.addedCategories.has(rem.category)) {
				return { status: "fallback", reason: "conflicting edit against rewritten unreleased section" };
			}
		}
	}

	for (const add of delta.added) {
		if (handledAddedComposites.has(compositeKey(add.category, add.key))) continue;
		if (unreleasedKeys.has(add.key) || releasedKeys.has(add.key)) continue;
		appendSubsectionLines(getOrCreateSubsection(unreleased, add.category), add.lines);
		unreleasedKeys.add(add.key);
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

	const oursRel = analyzeReleasedDiff(baseDoc, baseSplit.archiveLink, oursDoc, oursSplit.archiveLink);
	const theirsRel = analyzeReleasedDiff(baseDoc, baseSplit.archiveLink, theirsDoc, theirsSplit.archiveLink);

	if (oursRel.changedReleases && theirsRel.changedReleases) {
		return { status: "fallback", reason: "both sides modified released sections" };
	}

	const oursDelta = computeUnreleasedDelta(baseDoc, oursDoc, oursRel.misplacedAdditions);
	const theirsDelta = computeUnreleasedDelta(baseDoc, theirsDoc, theirsRel.misplacedAdditions);

	if (
		oursDelta.leadingChanged &&
		theirsDelta.leadingChanged &&
		!arraysEqual(oursDelta.leadingLines, theirsDelta.leadingLines)
	) {
		return { status: "fallback", reason: "conflicting unreleased leading text" };
	}

	if (oursRel.changedReleases) {
		const trunkUnreleased = getOrCreateUnreleasedSection(oursDoc);
		const failure = applyDeltaToUnreleased(
			trunkUnreleased,
			collectReleasedItemKeys(oursDoc),
			theirsDelta,
			"release-trunk",
		);
		if (failure) return failure;
		normalizeSection(trunkUnreleased);
		return { status: "merged", content: spliceUnreleasedSection(ours, trunkUnreleased) };
	}

	if (theirsRel.changedReleases) {
		const trunkUnreleased = getOrCreateUnreleasedSection(theirsDoc);
		const failure = applyDeltaToUnreleased(
			trunkUnreleased,
			collectReleasedItemKeys(theirsDoc),
			oursDelta,
			"release-trunk",
		);
		if (failure) return failure;
		normalizeSection(trunkUnreleased);
		return { status: "merged", content: spliceUnreleasedSection(theirs, trunkUnreleased) };
	}

	// Neither side changed released sections. Check for overlapping removals/edits.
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

		return { status: "fallback", reason: "both sides modified the same unreleased entry" };
	}

	// Use `base` as the released tail only when `ours` had poisoned bullets in released sections;
	// if only `theirs` was poisoned, `ours` has a clean tail and may have a modified prefix.
	const oursHasMisplaced = oursRel.misplacedAdditions.length > 0;
	const trunkRawForTail = oursHasMisplaced ? base : ours;
	const releasedKeys = collectReleasedItemKeys(oursHasMisplaced ? baseDoc : oursDoc);
	const mergedUnreleased = getOrCreateUnreleasedSection(oursDoc);

	const mergedKeys = collectSectionItemKeys(mergedUnreleased);
	for (const misplaced of oursRel.misplacedAdditions) {
		if (mergedKeys.has(misplaced.key) || releasedKeys.has(misplaced.key)) continue;
		appendSubsectionLines(getOrCreateSubsection(mergedUnreleased, misplaced.category), misplaced.lines);
		mergedKeys.add(misplaced.key);
	}

	const failure = applyDeltaToUnreleased(mergedUnreleased, releasedKeys, theirsDelta, "unreleased-merge");
	if (failure) return failure;

	normalizeSection(mergedUnreleased);
	return { status: "merged", content: spliceUnreleasedSection(trunkRawForTail, mergedUnreleased) };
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

	const [basePath, oursPath, theirsPath, markerSize] = args;
	if (!basePath || !oursPath || !theirsPath) {
		console.error(usage());
		process.exit(2);
	}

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
	} catch {
		// Fall through to standard 3-way merge-file on any unexpected read/parse error.
	}

	process.exit(await runFallbackMergeFile(oursPath, basePath, theirsPath, markerSize));
}

if (import.meta.main) {
	await main();
}
