import * as path from "node:path";
import { getLastChangelogVersionPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { Lexer } from "@oh-my-pi/pi-utils/marked";
import type { BunFile } from "bun";
import bundledChangelogPath from "../../CHANGELOG.md" with { type: "file" };
import type { SettingValueOf } from "../config/registry";

import type { cfgStartupChangelogMode } from "../modes/settings";

export interface ChangelogEntry {
	major: number;
	minor: number;
	patch: number;
	content: string;
}

/** Number of changelog releases shown by automatic and default recent views. */
export const RECENT_CHANGELOG_ENTRY_LIMIT = 3;
/** Maximum Markdown source bytes allowed in automatic startup release notes. */
export const STARTUP_CHANGELOG_MAX_BYTES = 64 * 1024;
/** Hint appended when automatic startup release notes are truncated. */
export const STARTUP_CHANGELOG_FULL_HINT = "Use `/changelog full` to view the complete changelog.";
/** Releases shown by `/changelog last` when no count is given. */
export const DEFAULT_LAST_CHANGELOG_COUNT = 1;
/** Usage line printed when `/changelog` arguments are not `full` or `last [N]`. */
export const CHANGELOG_COMMAND_USAGE = "Usage: /changelog [full|last [N]]";

/**
 * Parsed `/changelog` view. `recent` is the bare default; `last` is an explicit count.
 */
export type ChangelogView = { kind: "full" } | { kind: "recent"; count: number } | { kind: "last"; count: number };

/**
 * Parse `/changelog` arguments. `{ error }` is a usage string callers should print instead of entries.
 */
export function parseChangelogView(args: string): ChangelogView | { error: string } {
	const trimmed = args.trim().toLowerCase();
	if (!trimmed) return { kind: "recent", count: RECENT_CHANGELOG_ENTRY_LIMIT };
	if (trimmed === "full") return { kind: "full" };
	const match = trimmed.match(/^last(?:\s+(\d+))?$/);
	if (!match) return { error: CHANGELOG_COMMAND_USAGE };
	if (match[1] === undefined) return { kind: "last", count: DEFAULT_LAST_CHANGELOG_COUNT };
	const count = Number.parseInt(match[1], 10);
	if (count < 1) return { error: `${CHANGELOG_COMMAND_USAGE} (N must be a positive integer)` };
	return { kind: "last", count };
}

/** Newest-first slice for a parsed view. `full` returns a copy of every entry. */
export function selectChangelogEntries(entries: readonly ChangelogEntry[], view: ChangelogView): ChangelogEntry[] {
	return view.kind === "full" ? [...entries] : entries.slice(0, view.count);
}

/** Markdown generated from selected changelog entries and whether it hit a size cap. */
export interface RenderedChangelog {
	markdown: string;
	truncated: boolean;
}

/** One `###` category of release notes: its top-level list items as Markdown, newest release first. */
export interface ChangelogGroup {
	name: string;
	items: string[];
}

/** Automatic startup changelog decision, including whether the marker should advance. */
export interface StartupChangelogSelection {
	markdown: string | undefined;
	persistCurrentVersion: boolean;
	truncated: boolean;
	selectedEntries: number;
	totalUnseenEntries: number;
	latestVersion: string | undefined;
	/** The selected releases' notes by category, in release-notes order (see {@link groupChangelogEntries}). */
	groups: ChangelogGroup[];
}

const CHANGELOG_CATEGORY_ORDER = [
	"Breaking Changes",
	"Added",
	"Changed",
	"Deprecated",
	"Removed",
	"Fixed",
	"Security",
] as const;

function emptyStartupSelection(persistCurrentVersion: boolean): StartupChangelogSelection {
	return {
		markdown: undefined,
		persistCurrentVersion,
		truncated: false,
		selectedEntries: 0,
		totalUnseenEntries: 0,
		latestVersion: undefined,
		groups: [],
	};
}

/** Bucket for release bullets written above any `###` category heading, so the breakdown never loses them. */
const UNCATEGORIZED_CHANGELOG_CATEGORY = "Other";

/** Sort rank of a category: its place in {@link CHANGELOG_CATEGORY_ORDER}, unknown ones after every known one. */
function categoryRank(category: string): number {
	const rank = (CHANGELOG_CATEGORY_ORDER as readonly string[]).indexOf(category);
	return rank < 0 ? CHANGELOG_CATEGORY_ORDER.length : rank;
}

/**
 * The notes of `entries` (newest first) by category: the top-level list items the renderer shows under each `###`
 * heading, bullets above any heading under `Other`. Known categories come in {@link CHANGELOG_CATEGORY_ORDER}, the
 * rest after them by name.
 */
export function groupChangelogEntries(entries: readonly ChangelogEntry[]): ChangelogGroup[] {
	const groups = new Map<string, string[]>();
	for (const entry of entries) {
		let category = UNCATEGORIZED_CHANGELOG_CATEGORY;
		// Group what the renderer shows: top-level list items per `###` section, straight
		// from the shared lexer. There is no parallel list grammar left here to drift.
		for (const token of Lexer.lex(entry.content)) {
			if (token.type === "heading" && token.depth === 3) {
				const name = token.text.trim();
				category = name === "" ? UNCATEGORIZED_CHANGELOG_CATEGORY : name;
				continue;
			}
			if (token.type !== "list") continue;
			for (const item of token.items) {
				// A bare marker renders an empty item; it announces no change.
				if (!item.task && item.text.trim() === "") continue;
				let items = groups.get(category);
				if (!items) groups.set(category, (items = []));
				items.push(item.raw.trim());
			}
		}
	}
	return [...groups]
		.sort(([a], [b]) => categoryRank(a) - categoryRank(b) || (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, items]) => ({ name, items }));
}

function categoryLabel(category: string, count: number): string {
	if (category === "Breaking Changes") {
		return count === 1 ? "breaking change" : "breaking changes";
	}
	return category.toLowerCase();
}

/** Format the compact, deterministic startup update notice. */
export function formatStartupChangelogSummary(selection: StartupChangelogSelection): string {
	const latestVersion = selection.latestVersion;
	if (!latestVersion || selection.selectedEntries === 0) {
		return "Updated omp. Use /changelog for recent changes.";
	}

	const releaseCount = selection.selectedEntries;
	const changeCount = selection.groups.reduce((count, group) => count + group.items.length, 0);
	const releaseWord = releaseCount === 1 ? "release" : "releases";
	const changeWord = changeCount === 1 ? "change" : "changes";
	const firstLine =
		releaseCount === 1
			? `Updated to v${latestVersion} · ${changeCount} ${changeWord} in 1 release`
			: `Updated to v${latestVersion} · ${changeCount} ${changeWord} across ${releaseCount} ${releaseWord}`;

	const breakdown = selection.groups
		.map(group => `${group.items.length} ${categoryLabel(group.name, group.items.length)}`)
		.join(" · ");
	const omittedReleases = selection.totalUnseenEntries - selection.selectedEntries;
	const detailHint =
		omittedReleases > 0
			? `+${omittedReleases} earlier ${omittedReleases === 1 ? "release" : "releases"} · Use /changelog full for history.`
			: "Use /changelog for details.";

	return breakdown ? `${firstLine}\n${breakdown} · ${detailHint}` : `${firstLine}\n${detailHint}`;
}

/**
 * Parse changelog entries from omp's package asset when available, falling back
 * to the copy embedded in compiled binaries.
 *
 * The embedded fallback keeps standalone binaries self-contained without
 * resolving relative to the host project's cwd, which caused issue #1423.
 */
export function resolveBundledChangelogPath(assetPath: string, moduleUrl: string | URL): string | URL {
	if (path.isAbsolute(assetPath) || path.win32.isAbsolute(assetPath)) return assetPath;
	return new URL(assetPath, moduleUrl);
}

export async function parseChangelog(changelogPath: string | undefined): Promise<ChangelogEntry[]> {
	let content: string | undefined;
	if (changelogPath) {
		try {
			content = await Bun.file(changelogPath).text();
		} catch (error) {
			if (!isEnoent(error)) {
				logger.error(`Warning: Could not parse changelog: ${error}`);
			}
		}
	}
	content ??= await Bun.file(resolveBundledChangelogPath(bundledChangelogPath, import.meta.url)).text();

	return parseChangelogContent(content);
}

function parseChangelogContent(content: string): ChangelogEntry[] {
	const lines = content.split("\n");
	const entries: ChangelogEntry[] = [];

	let currentLines: string[] = [];
	let currentVersion: { major: number; minor: number; patch: number } | null = null;

	for (const line of lines) {
		if (line.startsWith("## ")) {
			if (currentVersion && currentLines.length > 0) {
				entries.push({
					...currentVersion,
					content: currentLines.join("\n").trim(),
				});
			}

			const versionMatch = line.match(/##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/);
			if (versionMatch) {
				currentVersion = {
					major: Number.parseInt(versionMatch[1], 10),
					minor: Number.parseInt(versionMatch[2], 10),
					patch: Number.parseInt(versionMatch[3], 10),
				};
				currentLines = [line];
			} else {
				currentVersion = null;
				currentLines = [];
			}
		} else if (currentVersion) {
			currentLines.push(line);
		}
	}

	if (currentVersion && currentLines.length > 0) {
		entries.push({
			...currentVersion,
			content: currentLines.join("\n").trim(),
		});
	}

	return entries;
}

async function parseStartupChangelog(
	changelogPath: string | undefined,
	lastVersion: ChangelogEntry,
): Promise<{ entries: ChangelogEntry[]; totalUnseenEntries: number }> {
	if (changelogPath) {
		try {
			return await parseStartupChangelogFile(Bun.file(changelogPath), lastVersion);
		} catch (error) {
			if (!isEnoent(error)) {
				logger.error(`Warning: Could not parse changelog: ${error}`);
			}
		}
	}
	return parseStartupChangelogFile(
		Bun.file(resolveBundledChangelogPath(bundledChangelogPath, import.meta.url)),
		lastVersion,
	);
}

async function parseStartupChangelogFile(
	file: BunFile,
	lastVersion: ChangelogEntry,
): Promise<{ entries: ChangelogEntry[]; totalUnseenEntries: number }> {
	const entries: ChangelogEntry[] = [];
	let currentVersion: ChangelogEntry | undefined;
	let currentLines: string[] | undefined;
	let totalUnseenEntries = 0;

	const finishCurrentEntry = () => {
		if (currentVersion && currentLines) {
			entries.push({ ...currentVersion, content: currentLines.join("\n").trim() });
		}
		currentVersion = undefined;
		currentLines = undefined;
	};
	const processLine = (line: string): boolean => {
		if (!line.startsWith("## ")) {
			currentLines?.push(line);
			return false;
		}

		finishCurrentEntry();
		const versionMatch = line.match(/##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/);
		if (!versionMatch) return false;

		const version = {
			major: Number.parseInt(versionMatch[1], 10),
			minor: Number.parseInt(versionMatch[2], 10),
			patch: Number.parseInt(versionMatch[3], 10),
			content: "",
		};
		if (compareChangelogEntries(version, lastVersion) <= 0) return true;

		totalUnseenEntries++;
		if (entries.length < RECENT_CHANGELOG_ENTRY_LIMIT) {
			currentVersion = version;
			currentLines = [line];
		}
		return false;
	};

	const decoder = new TextDecoder();
	let pending = "";
	const chunkSize = 32 * 1024;
	for (let start = 0; start < file.size; start += chunkSize) {
		const end = Math.min(start + chunkSize, file.size);
		pending += decoder.decode(await file.slice(start, end).arrayBuffer(), { stream: end < file.size });
		let newlineIndex = pending.indexOf("\n");
		while (newlineIndex !== -1) {
			if (processLine(pending.slice(0, newlineIndex))) {
				return { entries, totalUnseenEntries };
			}
			pending = pending.slice(newlineIndex + 1);
			newlineIndex = pending.indexOf("\n");
		}
	}
	// A seen-version stop already finished the current entry, so this is a no-op then.
	if (pending) processLine(pending + decoder.decode());
	finishCurrentEntry();
	return { entries, totalUnseenEntries };
}

/**
 * Compare changelog entries by their parsed version parts.
 * Returns: -1 if v1 < v2, 0 if v1 === v2, 1 if v1 > v2
 */
function compareChangelogEntries(v1: ChangelogEntry, v2: ChangelogEntry): number {
	if (v1.major !== v2.major) return v1.major - v2.major;
	if (v1.minor !== v2.minor) return v1.minor - v2.minor;
	return v1.patch - v2.patch;
}

/**
 * Parse an omp changelog marker version into comparable parts.
 */
export function parseChangelogVersion(version: string | undefined): ChangelogEntry | undefined {
	const match = version?.match(/^(\d+)\.(\d+)\.(\d+)$/);
	if (!match) {
		return undefined;
	}

	return {
		major: Number.parseInt(match[1], 10),
		minor: Number.parseInt(match[2], 10),
		patch: Number.parseInt(match[3], 10),
		content: "",
	};
}

/**
 * Get entries newer than lastVersion.
 */
export function getNewEntries(entries: ChangelogEntry[], lastVersion: string): ChangelogEntry[] {
	const parsedLastVersion = parseChangelogVersion(lastVersion);
	if (!parsedLastVersion) {
		return [];
	}

	return entries.filter(entry => compareChangelogEntries(entry, parsedLastVersion) > 0);
}

/**
 * Render changelog entries in the given (newest-first) order, matching CHANGELOG.md, and optionally cap the Markdown source size.
 */
export function renderChangelogEntries(
	entries: readonly ChangelogEntry[],
	options: { maxBytes?: number; truncationHint?: string } = {},
): RenderedChangelog {
	const markdown = entries.map(entry => entry.content).join("\n\n");
	if (options.maxBytes === undefined || Buffer.byteLength(markdown) <= options.maxBytes) {
		return { markdown, truncated: false };
	}

	const suffix = `\n\n…\n\n${options.truncationHint ?? STARTUP_CHANGELOG_FULL_HINT}`;
	let low = 0;
	let high = markdown.length;
	while (low < high) {
		const middle = Math.floor((low + high + 1) / 2);
		if (Buffer.byteLength(markdown.slice(0, middle) + suffix) <= options.maxBytes) {
			low = middle;
		} else {
			high = middle - 1;
		}
	}

	return { markdown: markdown.slice(0, low) + suffix, truncated: true };
}

function selectStartupChangelogEntries(
	newEntries: ChangelogEntry[],
	totalUnseenEntries: number,
): StartupChangelogSelection {
	if (newEntries.length === 0) {
		return emptyStartupSelection(false);
	}

	const rendered = renderChangelogEntries(newEntries, {
		maxBytes: STARTUP_CHANGELOG_MAX_BYTES,
		truncationHint: STARTUP_CHANGELOG_FULL_HINT,
	});
	const latestEntry = newEntries[0];
	return {
		markdown: rendered.markdown,
		persistCurrentVersion: true,
		truncated: rendered.truncated,
		selectedEntries: newEntries.length,
		totalUnseenEntries,
		latestVersion: latestEntry ? `${latestEntry.major}.${latestEntry.minor}.${latestEntry.patch}` : undefined,
		groups: groupChangelogEntries(newEntries),
	};
}

/**
 * Select bounded release notes for interactive startup.
 */
export function selectStartupChangelog(
	entries: ChangelogEntry[],
	lastVersion: string | undefined,
	currentVersion: string,
): StartupChangelogSelection {
	const parsedLastVersion = parseChangelogVersion(lastVersion);
	if (!parsedLastVersion) {
		return emptyStartupSelection(true);
	}
	const markerVersion = lastVersion ?? "";
	if (markerVersion === currentVersion) {
		return emptyStartupSelection(false);
	}

	const allNewEntries = getNewEntries(entries, markerVersion);
	return selectStartupChangelogEntries(allNewEntries.slice(0, RECENT_CHANGELOG_ENTRY_LIMIT), allNewEntries.length);
}

/**
 * Resolve and persist the automatic startup changelog decision.
 *
 * `lastVersion` is the marker as this launch read it ({@link readLastChangelogVersion});
 * `agentDir` locates the marker this call advances.
 * Hidden mode advances the marker only for an upgrade, so downgrades do not
 * erase knowledge of a newer version the user has already seen.
 */
export async function resolveStartupChangelogForDisplay(options: {
	mode: SettingValueOf<typeof cfgStartupChangelogMode>;
	currentVersion: string;
	lastVersion: string | undefined;
	changelogPath?: string;
	agentDir?: string;
}): Promise<StartupChangelogSelection | undefined> {
	const { lastVersion } = options;
	const parsedLastVersion = parseChangelogVersion(lastVersion);
	if (!parsedLastVersion) {
		await writeLastChangelogVersion(options.currentVersion, options.agentDir);
		return undefined;
	}
	if (lastVersion === options.currentVersion) {
		// Steady state: skip the changelog file read and parse.
		return undefined;
	}
	if (options.mode === "hidden") {
		const currentVersion = parseChangelogVersion(options.currentVersion);
		if (currentVersion && compareChangelogEntries(currentVersion, parsedLastVersion) > 0) {
			await writeLastChangelogVersion(options.currentVersion, options.agentDir);
		}
		return undefined;
	}
	const { entries, totalUnseenEntries } = await parseStartupChangelog(options.changelogPath, parsedLastVersion);
	const startupChangelog = selectStartupChangelogEntries(entries, totalUnseenEntries);
	if (startupChangelog.persistCurrentVersion) {
		await writeLastChangelogVersion(options.currentVersion, options.agentDir);
	}
	return startupChangelog.markdown ? startupChangelog : undefined;
}

// Re-export getChangelogPath from paths.ts for convenience
export { getChangelogPath } from "../config";

/**
 * Last omp version whose changelog the user has seen. Stored as a plain-text
 * marker file (`~/.omp/agent/last-changelog-version`) rather than in
 * `config.yml`, so version bumps never dirty user-tracked config files.
 */
export async function readLastChangelogVersion(agentDir?: string): Promise<string | undefined> {
	try {
		const value = (await Bun.file(getLastChangelogVersionPath(agentDir)).text()).trim();
		return value || undefined;
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to read last-changelog-version marker", { error: String(error) });
		}
		return undefined;
	}
}

/** Persist the last-seen changelog version marker. Best-effort: failures are logged, never thrown. */
export async function writeLastChangelogVersion(version: string, agentDir?: string): Promise<void> {
	try {
		await Bun.write(getLastChangelogVersionPath(agentDir), version);
	} catch (error) {
		logger.warn("Failed to persist last-changelog-version marker", { error: String(error) });
	}
}
