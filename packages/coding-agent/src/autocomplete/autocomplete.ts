import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fuzzyFind } from "@oh-my-pi/pi-natives";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import { slashCommandName } from "@oh-my-pi/pi-utils/slash-command";
import type { TspText } from "@oh-my-pi/pi-wire";
import { isOsJunkName } from "./os-junk";

import {
	extractAtFilePrefix,
	extractPathPrefix,
	findLeadingSlashCommandStart,
	findTrailingSlashCommandStart,
	getMidPromptSlashArgument,
	hasPromptTextBeforeSlash,
	isDirectoryCompletionValue,
	SKILL_NAMESPACE,
	subsequenceMatch,
} from "./tokens";

export {
	extractAtFilePrefix,
	findLeadingSlashCommandStart,
	findTrailingSlashCommandStart,
	isDirectoryCompletionValue,
	SKILL_NAMESPACE,
	subsequenceMatch,
} from "./tokens";

/**
 * How long an `@` fuzzy search may run before the immediate-directory prefix
 * listing is reported through `onPartial`. Fuzzy walks of normal repos finish
 * well under this, so they never flash an interim list; huge roots (a volume
 * of sibling projects) take seconds and would otherwise show nothing new.
 */
const AT_PARTIAL_DELAY_MS = 150;

/**
 * Without a deadline the native walk follows symlinks at unbounded depth and never returns.
 */
const AT_FUZZY_TIMEOUT_MS = 1_500;

function buildAutocompleteFuzzyDiscoveryProfile(
	query: string,
	basePath: string,
	signal?: AbortSignal,
): {
	query: string;
	path: string;
	maxResults: number;
	hidden: boolean;
	gitignore: boolean;
	cache: boolean;
	timeoutMs: number;
	signal?: AbortSignal;
} {
	return {
		query,
		path: basePath,
		maxResults: 100,
		hidden: true,
		gitignore: true,
		cache: true,
		timeoutMs: AT_FUZZY_TIMEOUT_MS,
		...(signal ? { signal } : {}),
	};
}

function parsePathPrefix(prefix: string): { rawPrefix: string; isAtPrefix: boolean; isQuotedPrefix: boolean } {
	if (prefix.startsWith('@"')) {
		return { rawPrefix: prefix.slice(2), isAtPrefix: true, isQuotedPrefix: true };
	}
	if (prefix.startsWith('"')) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: false, isQuotedPrefix: true };
	}
	if (prefix.startsWith("@")) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: true, isQuotedPrefix: false };
	}
	return { rawPrefix: prefix, isAtPrefix: false, isQuotedPrefix: false };
}

function buildCompletionValue(
	path: string,
	options: { isDirectory: boolean; isAtPrefix: boolean; isQuotedPrefix: boolean },
): string {
	const needsQuotes = options.isQuotedPrefix || path.includes(" ");
	const prefix = options.isAtPrefix ? "@" : "";

	if (!needsQuotes) {
		return `${prefix}${path}`;
	}

	const openQuote = `${prefix}"`;
	const closeQuote = options.isDirectory ? "" : '"';
	return `${openQuote}${path}${closeQuote}`;
}

/** Ranked-tier subsequence score (100/80/60/40−gaps·5); higher is better, 0 is no match. */
export function subsequenceScore(query: string, target: string): number {
	if (query.length === 0) return 1;
	if (target === query) return 100;
	if (target.startsWith(query)) return 80;
	if (target.includes(query)) return 60;

	// Subsequence match - score by how "tight" the match is
	// (fewer gaps between matched characters = higher score)
	let qi = 0;
	let gaps = 0;
	let lastMatchIdx = -1;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (query[qi] === target[ti]) {
			if (lastMatchIdx >= 0 && ti - lastMatchIdx > 1) gaps++;
			lastMatchIdx = ti;
			qi++;
		}
	}
	if (qi !== query.length) return 0;

	// Base score 40 for subsequence, minus penalty for gaps
	return Math.max(1, 40 - gaps * 5);
}

export interface AutocompleteItem {
	/** Remove the live invocation, then run on Enter (bare name) or any explicit pick (subcommand row). */
	inlineAction?: { accept: "enter" | "pick"; run: () => void };
	value: string;
	label: string;
	description?: string;
	/** Optional type-indicator glyph rendered in an aligned column before the label */
	icon?: string;
	/** Named icon for TSP terminals (`folder`, `file`, a slash-command icon name). */
	iconName?: string;
	/** Native detail when it differs from {@link description} (static text, parent dir). */
	nativeDetail?: string;
	/** Live state drawn right-aligned natively ("demo/demo", "off"). */
	state?: TspText;
	/** Dim hint text shown inline after cursor when this item is selected */
	hint?: string;
	/**
	 * Slash command matched only through its description, not its name or an alias:
	 * a browse hit, so Enter submits the typed text instead of running it unless the
	 * user moved the selection onto it.
	 */
	descriptionMatch?: boolean;
}

type Awaitable<T> = T | Promise<T>;

/**
 * `^` model mention completion at the cursor. `unhandled` means no mention token there, or
 * another completion outranks it, so the async {@link AutocompleteProvider.getSuggestions} decides.
 * `pending` is a model discovery pass that may add candidates (it never rejects); re-query once it settles.
 */
export type ModelMentionCompletion =
	| { kind: "unhandled" }
	| { kind: "no-match"; pending?: Promise<void> }
	| { kind: "matched"; suggestions: { items: AutocompleteItem[]; prefix: string }; pending?: Promise<void> };

export interface SlashCommand {
	/** Offer this command's bare invocation as an action in a draft. */
	runInline?: () => void;
	name: string;
	aliases?: string[];
	description?: string;
	/** Optional type-indicator glyph shown before the command name in autocomplete */
	icon?: string;
	/** Named icon for TSP terminals, drawn instead of the {@link icon} glyph. */
	iconName?: string;
	argumentHint?: string;
	/** Whether the command consumes argument text after the command name. False means the full input stays normal prompt text once args are present. */
	allowArgs?: boolean;
	/** Set false when arguments are not file paths and must not fall back to file completion. */
	allowFileArgs?: boolean;
	/** The argument is one model selector, completed by the model mention palette instead of {@link getArgumentCompletions}. */
	modelArgument?: boolean;
	/** Dynamic display-only description for slash-command autocomplete. Must be synchronous and side-effect free. */
	getAutocompleteDescription?: () => string | undefined;
	// Function to get argument completions for this command
	// Returns null if no argument completion is available
	getArgumentCompletions?(argumentPrefix: string): Awaitable<AutocompleteItem[] | null>;
	/** Reviewed subcommand rows to run when picked in a draft. Never executes the typed argument text. */
	getInlineArgumentCompletions?(argumentPrefix: string): AutocompleteItem[] | null;
	/** Return inline hint text for the current argument state (shown as dim ghost text after cursor) */
	getInlineHint?(argumentText: string): string | null;
}

export interface AutocompleteProvider {
	/**
	 * Get autocomplete suggestions for current text/cursor position. Expensive providers SHOULD stop when `signal` aborts.
	 * Slow providers MAY report interim suggestions through `onPartial` before resolving; the resolved value supersedes them.
	 */
	getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
		onPartial?: (suggestions: { items: AutocompleteItem[]; prefix: string }) => void,
	): Promise<{
		items: AutocompleteItem[];
		prefix: string; // What we're matching against (e.g., "/" or "src/")
	} | null>;

	/** Apply the selected item and return new text + cursor position */
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
		onApplied?: () => void;
	};

	/** Get inline hint text to show as dim ghost text after the cursor */
	getInlineHint?(lines: string[], cursorLine: number, cursorCol: number): string | null;
	/**
	 * Synchronously list slash command-name completions for a leading slash token (no async I/O).
	 * Mirrors the command-name branch of {@link getSuggestions}, including the bare `/` listing and
	 * the collapsed `/skill:` namespace row. Returns null outside a command-name token or with no match.
	 */
	trySyncSlashCompletion?(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null;
	/** Synchronously resolve mid-prompt slash completions at the caret. */
	trySyncMidPromptSlashCompletion?(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): { items: AutocompleteItem[]; prefix: string } | null;
	/**
	 * Synchronously list `^` model mention completions for the token at the cursor, so a
	 * shown mention popup never lags the typed text.
	 */
	trySyncModelMentionCompletion?(lines: string[], cursorLine: number, cursorCol: number): ModelMentionCompletion;
	/**
	 * Synchronously try to expand text immediately before the cursor (no async I/O).
	 * Called after every single-character insert. Implementations MUST cheaply
	 * early-return when the trailing context cannot trigger them.
	 * Returns the number of characters to delete immediately before the cursor
	 * and the literal string to insert in their place, or null to leave the
	 * buffer untouched.
	 */
	trySyncInlineReplace?(textBeforeCursor: string): { replaceLen: number; insert: string } | null;

	/**
	 * Force file-path completion (called on Tab). Returns matched items plus the
	 * full prefix, or null when no path token sits before the cursor. Present on
	 * file-aware providers; absent on slash-only ones.
	 * Expensive providers SHOULD stop when `signal` aborts.
	 */
	getForceFileSuggestions?(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null>;

	/** Whether a Tab press should attempt file completion at the cursor. */
	shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
}

type CommandEntry = SlashCommand | AutocompleteItem;
/** Optional behaviors for {@link CombinedAutocompleteProvider}. */
export interface CombinedAutocompleteOptions {
	/** Usage frecency per command name; higher values rank earlier among equal text-match scores. */
	commandUsage?: (name: string) => number;
}

function getCommandName(cmd: CommandEntry): string | undefined {
	return "name" in cmd ? cmd.name : cmd.value;
}

function getCommandAliases(cmd: CommandEntry): string[] {
	if (!("aliases" in cmd) || !Array.isArray(cmd.aliases)) return [];
	return cmd.aliases.filter(alias => typeof alias === "string" && alias.length > 0);
}

function getStaticCommandDescription(cmd: CommandEntry): string {
	return cmd.description ?? "";
}

function getAutocompleteCommandDescription(cmd: CommandEntry): string {
	if ("getAutocompleteDescription" in cmd && typeof cmd.getAutocompleteDescription === "function") {
		return cmd.getAutocompleteDescription() ?? cmd.description ?? "";
	}
	return cmd.description ?? "";
}

/**
 * Native split of a command's autocomplete text: a live description in
 * `Label: state` form ("Model: demo/demo") becomes the static description as
 * the detail and the state as the item's right-aligned value.
 */
function nativeCommandText(
	liveDesc: string,
	staticDesc: string,
	hint: string | undefined,
): Pick<AutocompleteItem, "nativeDetail" | "state"> {
	if (!liveDesc || liveDesc === staticDesc) return {};
	const colon = liveDesc.indexOf(": ");
	if (colon <= 0) return {};
	const detail = staticDesc || liveDesc.slice(0, colon);
	return { nativeDetail: hint ? `${hint} - ${detail}` : detail, state: liveDesc.slice(colon + 2) };
}

/** Whether the text before the cursor is still a slash command name (`/cmd` with no space after it). */
function isTypingSlashCommandName(textBeforeCursor: string): boolean {
	const trimmed = textBeforeCursor.trim();
	return trimmed.startsWith("/") && !trimmed.includes(" ");
}

function commandMatchesNameOrAlias(cmd: CommandEntry, commandName: string): boolean {
	const name = getCommandName(cmd);
	if (name === commandName) return true;
	return getCommandAliases(cmd).includes(commandName);
}

export function scoreCommandTextMatch(lowerPrefix: string, lowerTarget: string): number {
	if (lowerPrefix.length === 0) return 1;
	if (lowerPrefix === lowerTarget) return 1000;
	// Flat score for every prefix match so same-prefix commands keep registry
	// order under the stable sort. A length penalty here would rank the shorter
	// name first (e.g. `/set` → `setup` above `settings`), silently changing the
	// command that the sync-completion path applies on Enter.
	if (lowerTarget.startsWith(lowerPrefix)) return 900;
	return subsequenceMatch(lowerPrefix, lowerTarget) ? subsequenceScore(lowerPrefix, lowerTarget) : 0;
}

function buildSlashCommandCompletions(
	commands: CommandEntry[],
	lowerPrefix: string,
	commandUsage: CombinedAutocompleteOptions["commandUsage"],
	// For submitted commands, collect the *possible* matches for a longer
	// prefix, in registry order (not the current ranked/display order).
	nextCandidates?: CommandEntry[],
	midPrompt?: "skills" | "skills-and-actions",
): AutocompleteItem[] {
	const ranked: { item: AutocompleteItem; score: number; usage: number }[] = [];
	const collapseSkills = nextCandidates !== undefined && !lowerPrefix.startsWith(SKILL_NAMESPACE);
	const approachesNamespace = SKILL_NAMESPACE.startsWith(lowerPrefix);
	const commandTier = collapseSkills && !approachesNamespace ? strongestCommandTier(commands, lowerPrefix) : 0;
	let skillCount = 0;
	let skillIcon: string | undefined;
	let skillIconName: string | undefined;

	const rank = (cmd: CommandEntry, name: string, nameScore: number, inline?: () => void): boolean => {
		const staticDesc = getStaticCommandDescription(cmd);
		const descScore = !inline && staticDesc ? subsequenceScore(lowerPrefix, staticDesc.toLowerCase()) * 0.5 : 0;
		let score = Math.max(nameScore, descScore);
		let value = name;
		let label = "name" in cmd ? name : cmd.label;
		let descriptionMatch = nameScore === 0;
		if (lowerPrefix) {
			for (const alias of getCommandAliases(cmd)) {
				if (alias === name) continue;
				const aliasScore = inline
					? commandBreakoutTier(lowerPrefix, alias.toLowerCase())
					: scoreCommandTextMatch(lowerPrefix, alias.toLowerCase());
				if (aliasScore === 0) continue;
				// A weaker alias hit still allows Enter to accept a description hit.
				descriptionMatch = false;
				if (aliasScore <= score) continue;
				score = aliasScore;
				if (!inline) {
					value = alias;
					label = alias;
				}
			}
		}
		if (!score) return false;
		const hint = "argumentHint" in cmd ? cmd.argumentHint : undefined;
		const liveDesc = getAutocompleteCommandDescription(cmd);
		const description = hint ? (liveDesc ? `${hint} - ${liveDesc}` : hint) : liveDesc;
		ranked.push({
			score,
			usage: commandUsage?.(name) ?? 0,
			item: {
				value,
				label,
				...(cmd.icon && { icon: cmd.icon }),
				...(cmd.iconName && { iconName: cmd.iconName }),
				...(description && { description }),
				...nativeCommandText(liveDesc, staticDesc, hint),
				...(descriptionMatch && { descriptionMatch: true }),
				...(inline && { inlineAction: { accept: "enter" as const, run: inline } }),
			},
		});
		return true;
	};

	for (const cmd of commands) {
		const name = getCommandName(cmd);
		if (!name) continue;
		if (midPrompt && !name.startsWith(SKILL_NAMESPACE)) {
			if (midPrompt === "skills-and-actions" && lowerPrefix && "name" in cmd && cmd.runInline) {
				rank(cmd, name, commandBreakoutTier(lowerPrefix, name.toLowerCase()), cmd.runInline);
			}
			continue;
		}
		let skillTier = 0;
		if (name.startsWith(SKILL_NAMESPACE)) {
			if (midPrompt && !midPromptSkillTokenMatches(lowerPrefix, name, getStaticCommandDescription(cmd))) continue;
			if (collapseSkills && approachesNamespace) {
				// Any skill may appear when the user completes or leaves `skill:`.
				skillCount++;
				skillIcon ??= cmd.icon;
				skillIconName ??= cmd.iconName;
				nextCandidates.push(cmd);
				continue;
			}
			skillTier = lowerPrefix
				? skillBareNameBreakoutTier(lowerPrefix, name.slice(SKILL_NAMESPACE.length).toLowerCase())
				: 950;
			if (collapseSkills && skillTier <= commandTier) {
				// A competing name or alias can stop matching on the next key.
				if (skillTier) nextCandidates.push(cmd);
				continue;
			}
		}
		const nameScore = Math.max(skillTier, scoreCommandTextMatch(lowerPrefix, name.toLowerCase()));
		if (rank(cmd, name, nameScore)) nextCandidates?.push(cmd);
	}
	if (skillCount) {
		const group = {
			name: SKILL_NAMESPACE,
			description: `${skillCount} skill${skillCount === 1 ? "" : "s"}`,
			...(skillIcon && { icon: skillIcon }),
			...(skillIconName && { iconName: skillIconName }),
		};
		rank(group, group.name, lowerPrefix ? scoreCommandTextMatch(lowerPrefix, group.name) : 950);
	}
	return ranked.sort((a, b) => b.score - a.score || b.usage - a.usage).map(match => match.item);
}

/** Exact/leading-prefix tier for ordinary command names and aliases. */
function commandBreakoutTier(lowerPrefix: string, lowerTarget: string): number {
	if (lowerPrefix === lowerTarget) return 1000;
	if (lowerTarget.startsWith(lowerPrefix)) return 900;
	return 0;
}

/**
 * Match a bare skill name from the beginning of any hyphen-delimited segment.
 * This stays allocation-free on the hot path: it scans segment boundaries
 * in-place and never materializes split/slice arrays.
 *
 * Inner-segment hits rank at leading-prefix strength (900), never above it:
 * a command whose name starts with the query must not lose to a skill that
 * only contains the query mid-name (`/job` → `jobs` before
 * `skill:…-job-…`; #18891). Only a bare-name-exact hit keeps the 1000 tier.
 * On a tier tie with an ordinary command, the submitted popup keeps the
 * ordinary command and hides the skill.
 */
function skillBareNameBreakoutTier(lowerPrefix: string, lowerBareName: string): number {
	if (lowerPrefix.length === 0) return 0;
	if (lowerPrefix === lowerBareName) return 1000;
	if (lowerBareName.startsWith(lowerPrefix)) return 900;

	let segmentStart = 0;
	while (segmentStart < lowerBareName.length) {
		while (segmentStart < lowerBareName.length && lowerBareName.charCodeAt(segmentStart) !== 45) {
			segmentStart += 1;
		}
		segmentStart += 1;
		if (segmentStart >= lowerBareName.length) break;

		if (lowerBareName.startsWith(lowerPrefix, segmentStart)) return 900;
	}

	return 0;
}

/** A bare skill breaks out only when it beats every ordinary name and alias. */
function strongestCommandTier(commands: CommandEntry[], lowerPrefix: string): number {
	let tier = 0;
	for (const cmd of commands) {
		const name = getCommandName(cmd);
		if (!name || name.startsWith(SKILL_NAMESPACE)) continue;
		tier = Math.max(tier, commandBreakoutTier(lowerPrefix, name.toLowerCase()));
		for (const alias of getCommandAliases(cmd)) {
			tier = Math.max(tier, commandBreakoutTier(lowerPrefix, alias.toLowerCase()));
		}
		if (tier === 1000) break;
	}
	return tier;
}

/**
 * Whether a mid-prompt slash token (`prose … /tok`) is skill-shaped enough to
 * surface `name` in the skill popup. Deliberately stricter than submitted
 * slash-command matching: a stray `/word` in running prose must not keep the
 * popup alive through fuzzy name/description hits, so a token only matches as
 * - a prefix of the `skill:` namespace (incl. the bare `/` entry point),
 * - an explicit `skill:…` query (full fuzzy name/description search), or
 * - a prefix at the start of the skill bare name or one of its hyphen-delimited
 *   segments (`/hum` → `skill:humanizer`, `/last` → `skill:research-last30days`).
 * Anything else yields no items, letting the caller fall through to path
 * completion or close the popup. Shared with the editor's accept-time
 * staleness guard so Tab/Enter never accepts a skill the refreshed popup
 * would no longer show.
 */
export function midPromptSkillTokenMatches(lowerToken: string, name: string, description?: string): boolean {
	if (SKILL_NAMESPACE.startsWith(lowerToken)) return true;
	const lowerName = name.toLowerCase();
	if (lowerToken.startsWith(SKILL_NAMESPACE)) {
		if (scoreCommandTextMatch(lowerToken, lowerName) > 0) return true;
		return !!description && scoreCommandTextMatch(lowerToken, description.toLowerCase()) > 0;
	}
	return (
		lowerName.startsWith(SKILL_NAMESPACE) &&
		skillBareNameBreakoutTier(lowerToken, lowerName.slice(SKILL_NAMESPACE.length)) > 0
	);
}

function midPromptSlashStart(lines: string[], cursorLine: number, textBeforeCursor: string): number | null {
	const start = findTrailingSlashCommandStart(textBeforeCursor);
	return start !== null && hasPromptTextBeforeSlash(lines, cursorLine, textBeforeCursor, start) ? start : null;
}

const DIR_CACHE_MAX = 100;
const DIR_CACHE_EVICT = 50;

/**
 * Drops the `count` oldest entries once `map` exceeds `max`. Callers delete a
 * key before re-setting it, so Map insertion order is refresh order.
 */
function evictOldest(map: Map<string, unknown>, max: number, count: number): void {
	if (map.size <= max) return;
	let remaining = count;
	for (const key of map.keys()) {
		if (remaining-- === 0) break;
		map.delete(key);
	}
}

// Combined provider that handles both slash commands and file paths.
export class CombinedAutocompleteProvider implements AutocompleteProvider {
	#commands: CommandEntry[];
	#basePath: string;
	#commandUsage?: (name: string) => number;
	#previousSlash?: { prefix: string; candidates: CommandEntry[] };
	// Intentionally separate from omp-natives cache: this cache is a local,
	// per-directory readdir fast-path for prefix completions. Global fuzzy
	// discovery continues to use native fuzzyFind + shared scan cache.
	#dirCache: Map<string, { entries: fs.Dirent[]; timestamp: number }> = new Map();
	// Whether a scoped fuzzy query's base (`src/` in `@src/foo`) is a directory;
	// stat'ing it on every keystroke is redundant while the base is unchanged.
	#scopedBaseCache: Map<string, { isDirectory: boolean; timestamp: number }> = new Map();
	readonly #DIR_CACHE_TTL = 2000; // 2 seconds

	constructor(
		commands: CommandEntry[] = [],
		basePath: string = getProjectDir(),
		options?: CombinedAutocompleteOptions,
	) {
		this.#commands = commands;
		this.#basePath = basePath;
		this.#commandUsage = options?.commandUsage;
	}

	#submittedSlashCompletions(lowerPrefix: string): AutocompleteItem[] {
		const previous = this.#previousSlash;
		const commands = previous && lowerPrefix.startsWith(previous.prefix) ? previous.candidates : this.#commands;
		const candidates: CommandEntry[] = [];
		const items = buildSlashCommandCompletions(commands, lowerPrefix, this.#commandUsage, candidates);
		this.#previousSlash = { prefix: lowerPrefix, candidates };
		return items;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
		onPartial?: (suggestions: { items: AutocompleteItem[]; prefix: string }) => void,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		if (signal?.aborted) return null;
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		const leadingSlashStart = findLeadingSlashCommandStart(textBeforeCursor);
		const midPromptStart = midPromptSlashStart(lines, cursorLine, textBeforeCursor);
		const midPrompt = this.#midPromptSlashSuggestions(lines, cursorLine, textBeforeCursor, midPromptStart);
		if (midPrompt) return midPrompt;
		if (
			midPromptStart === null &&
			leadingSlashStart !== null &&
			!hasPromptTextBeforeSlash(lines, cursorLine, textBeforeCursor, leadingSlashStart)
		) {
			const commandText = textBeforeCursor.slice(leadingSlashStart);
			const spaceIndex = commandText.indexOf(" ");

			if (spaceIndex === -1) {
				// No space yet - complete command names
				const prefix = commandText.slice(1); // Remove the "/"
				const lowerPrefix = prefix.toLowerCase();

				const matches = this.#submittedSlashCompletions(lowerPrefix);

				if (matches.length > 0) {
					return {
						items: matches,
						// Preserve the full text-before-cursor for submitted slash
						// commands so the editor's Enter-staleness check still applies
						// completion for `  /sk`.
						prefix: textBeforeCursor,
					};
				}
				if (!commandText.slice(1).includes("/")) {
					return null;
				}

				// A slash token with no matching command may still be an absolute
				// path (`/tmp/fo` at prompt start); fall
				// through to file-path completion.
			} else {
				// Give matched commands first chance to complete arguments, then
				// fall through to prompt-composer file completion when they have
				// no argument provider or it has no matches.
				const commandName = commandText.slice(1, spaceIndex); // Command without "/"
				const argumentText = commandText.slice(spaceIndex + 1); // Text after space

				const command = this.#commands.find(cmd => commandMatchesNameOrAlias(cmd, commandName));
				if (command && "allowArgs" in command && command.allowArgs === false && !/\S/.test(argumentText)) {
					return null;
				}
				if (
					command &&
					(!("allowArgs" in command) || command.allowArgs !== false) &&
					"getArgumentCompletions" in command &&
					command.getArgumentCompletions
				) {
					const argumentSuggestions = await command.getArgumentCompletions(argumentText);
					if (Array.isArray(argumentSuggestions) && argumentSuggestions.length > 0) {
						return {
							items: argumentSuggestions,
							prefix: argumentText,
						};
					}
				}
			}
		}

		if (!this.#allowsFileArguments(lines, cursorLine, textBeforeCursor)) return null;

		// Check for @ file reference (fuzzy search) - must be after a delimiter or at start
		const atPrefix = extractAtFilePrefix(textBeforeCursor);
		if (atPrefix) {
			const { rawPrefix, isQuotedPrefix } = parsePathPrefix(atPrefix);
			// Recursive fuzzy walks rooted outside the project (e.g. `@../`,
			// `@~/`, `@/abs`) can be huge — a parent dir full of sibling
			// projects blows past several seconds of latency. Outside cwd,
			// fall back to plain prefix listing of the immediate directory
			// (matches Claude Code's behavior). Inside cwd we keep the
			// fuzzy-then-prefix flow.
			if (rawPrefix.length > 0 && this.#isOutsideCwd(rawPrefix)) {
				const items = await this.#getFileSuggestions(atPrefix);
				if (items.length === 0) return null;
				return { items, prefix: atPrefix };
			}
			if (rawPrefix.length === 0) {
				const items = await this.#getFileSuggestions("@");
				return items.length > 0 ? { items, prefix: atPrefix } : null;
			}
			const fuzzy = this.#getFuzzyFileSuggestions(rawPrefix, { isQuotedPrefix, signal });
			if (onPartial) {
				const settled = await Promise.race([
					fuzzy.then(() => true),
					Bun.sleep(AT_PARTIAL_DELAY_MS).then(() => false),
				]);
				if (!settled) {
					const listing = await this.#getFileSuggestions(atPrefix);
					if (listing.length > 0 && !signal?.aborted) onPartial({ items: listing, prefix: atPrefix });
				}
			}
			const suggestions = await fuzzy;
			if (suggestions.length === 0) {
				const fallback = await this.#getFileSuggestions(atPrefix);
				if (fallback.length === 0) return null;
				return { items: fallback, prefix: atPrefix };
			}

			return {
				items: suggestions,
				prefix: atPrefix,
			};
		}

		// Check for file paths - triggered by Tab or if we detect a path pattern
		const pathMatch = extractPathPrefix(textBeforeCursor, false);

		if (pathMatch !== null) {
			const suggestions = await this.#getFileSuggestions(pathMatch);
			if (suggestions.length === 0) return null;

			// Check if we have an exact match that is a directory
			// In that case, we might want to return suggestions for the directory content instead
			// But only if the prefix ends with /
			if (suggestions.length === 1 && suggestions[0]?.value === pathMatch && !pathMatch.endsWith("/")) {
				// Exact match found (e.g. user typed "src" and "src/" is the only match)
				// We still return it so user can select it and add /
				return {
					items: suggestions,
					prefix: pathMatch,
				};
			}

			return {
				items: suggestions,
				prefix: pathMatch,
			};
		}

		return null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		const afterCursor = currentLine.slice(cursorCol);

		const leadingSlashStart = findLeadingSlashCommandStart(textBeforeCursor);
		const trailingSlashStart = findTrailingSlashCommandStart(textBeforeCursor);
		const isMidPromptSlashLookup =
			(item.inlineAction?.accept === "enter" || item.value.startsWith("skill:")) &&
			trailingSlashStart !== null &&
			hasPromptTextBeforeSlash(lines, cursorLine, textBeforeCursor, trailingSlashStart) &&
			findTrailingSlashCommandStart(prefix) !== null;

		if (isMidPromptSlashLookup && trailingSlashStart !== null) {
			// Tab spells the canonical name. Enter the argument slot only for commands with reviewed choices.
			const beforeSlash = currentLine.slice(0, trailingSlashStart);
			const keepBare =
				item.inlineAction &&
				!this.#commands.some(cmd => "name" in cmd && cmd.name === item.value && cmd.getInlineArgumentCompletions);
			const insert = keepBare ? `/${item.value}` : `/${item.value} `;
			const newLine = `${beforeSlash}${insert}${afterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;
			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforeSlash.length + insert.length,
			};
		}

		// Slash command suggestions can be accepted before an async refresh
		// catches up to newly typed characters. Replace the live command token,
		// not only the prefix captured when the suggestion list was rendered.
		// Absolute-path completions share the leading-slash prefix shape but
		// insert values starting with `/` (or `"` when quoted); those must take
		// the path tail below instead of command-style `/<name> ` insertion.
		const isPathCompletionItem = item.value.startsWith("/") || item.value.startsWith('"');
		if (findLeadingSlashCommandStart(prefix) !== null && leadingSlashStart !== null && !isPathCompletionItem) {
			const slashPrefix = textBeforeCursor.slice(leadingSlashStart);
			// A `/` past the leading one usually means an absolute path, but a
			// namespaced skill (`skill:<ns>/<name>`) is a real command name too.
			const isKnownCommand = this.#commands.some(cmd => commandMatchesNameOrAlias(cmd, item.value));
			if (!slashPrefix.includes(" ") && (isKnownCommand || !slashPrefix.slice(1).includes("/"))) {
				const beforeSlash = currentLine.slice(0, leadingSlashStart);
				// The collapsed `/skill:` namespace row completes to the namespace
				// itself: no trailing space, so completion continues with the
				// individual skills instead of finishing a command token.
				const insert = item.value === SKILL_NAMESPACE ? `/${item.value}` : `/${item.value} `;
				const newLine = `${beforeSlash}${insert}${afterCursor}`;
				const newLines = [...lines];
				newLines[cursorLine] = newLine;

				return {
					lines: newLines,
					cursorLine,
					cursorCol: beforeSlash.length + insert.length,
				};
			}
		}

		let beforePrefix = currentLine.slice(0, cursorCol - prefix.length);

		// Check if we're completing a file attachment (prefix starts with "@")
		if (prefix.startsWith("@")) {
			const liveAtPrefix = extractAtFilePrefix(textBeforeCursor);
			if (liveAtPrefix) {
				beforePrefix = currentLine.slice(0, cursorCol - liveAtPrefix.length);
			}
			// This is a file attachment completion
			const isDirectory = isDirectoryCompletionValue(item.value);
			const suffix = isDirectory ? "" : " ";
			const newLine = `${beforePrefix + item.value}${suffix}${afterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length + suffix.length,
			};
		}

		// Slash command argument and plain file path completion both fall through
		// to the path-completion tail below — `beforePrefix` already covers the
		// rendered prefix, which preserves earlier arguments (e.g. accepting
		// `package.json` for `/swarm run pac<Tab>` keeps the `run` token intact).
		// For file paths, complete the path
		const newLine = beforePrefix + item.value + afterCursor;
		const newLines = [...lines];
		newLines[cursorLine] = newLine;

		return {
			lines: newLines,
			cursorLine,
			cursorCol: beforePrefix.length + item.value.length,
		};
	}

	// Expand home directory (~/) to actual home path
	#expandHomePath(filePath: string): string {
		if (filePath.startsWith("~/")) {
			const expandedPath = path.join(os.homedir(), filePath.slice(2));
			// Preserve trailing slash if original path had one
			return filePath.endsWith("/") && !expandedPath.endsWith("/") ? `${expandedPath}/` : expandedPath;
		} else if (filePath === "~") {
			return os.homedir();
		}
		return filePath;
	}

	// Resolve `rawPrefix` lexically (no I/O) and report whether it points
	// somewhere outside `this.#basePath`. Used to skip recursive fuzzy walks
	// rooted at parent / absolute / home paths — those routinely include
	// thousands of unrelated files and stall the UI for seconds.
	#isOutsideCwd(rawPrefix: string): boolean {
		if (rawPrefix.length === 0) return false;
		let target: string;
		if (rawPrefix.startsWith("~")) {
			target = this.#expandHomePath(rawPrefix);
		} else if (path.isAbsolute(rawPrefix)) {
			target = rawPrefix;
		} else {
			target = path.resolve(this.#basePath, rawPrefix);
		}
		const rel = path.relative(this.#basePath, target);
		if (rel === "" || rel === ".") return false;
		if (path.isAbsolute(rel)) return true;
		const firstSep = rel.indexOf(path.sep);
		const head = firstSep === -1 ? rel : rel.slice(0, firstSep);
		return head === "..";
	}

	async #resolveScopedFuzzyQuery(
		rawQuery: string,
	): Promise<{ baseDir: string; query: string; displayBase: string } | null> {
		const slashIndex = rawQuery.lastIndexOf("/");
		if (slashIndex === -1) {
			return null;
		}

		const displayBase = rawQuery.slice(0, slashIndex + 1);
		const query = rawQuery.slice(slashIndex + 1);

		let baseDir: string;
		if (displayBase.startsWith("~/")) {
			baseDir = this.#expandHomePath(displayBase);
		} else if (displayBase.startsWith("/")) {
			baseDir = displayBase;
		} else {
			baseDir = path.join(this.#basePath, displayBase);
		}

		const now = Date.now();
		let cachedBase = this.#scopedBaseCache.get(baseDir);
		if (!cachedBase || now - cachedBase.timestamp >= this.#DIR_CACHE_TTL) {
			let isDirectory = false;
			try {
				isDirectory = (await fs.promises.stat(baseDir)).isDirectory();
			} catch {
				// Missing or inaccessible base: not a scope.
			}
			cachedBase = { isDirectory, timestamp: now };
			this.#scopedBaseCache.delete(baseDir);
			this.#scopedBaseCache.set(baseDir, cachedBase);
			evictOldest(this.#scopedBaseCache, DIR_CACHE_MAX, DIR_CACHE_EVICT);
		}
		if (!cachedBase.isDirectory) {
			return null;
		}

		return { baseDir, query, displayBase };
	}

	#scopedPathForDisplay(displayBase: string, relativePath: string): string {
		if (displayBase === "/") {
			return `/${relativePath}`;
		}
		return `${displayBase}${relativePath}`;
	}

	async #getCachedDirEntries(searchDir: string): Promise<fs.Dirent[]> {
		const now = Date.now();
		const cached = this.#dirCache.get(searchDir);

		if (cached && now - cached.timestamp < this.#DIR_CACHE_TTL) {
			return cached.entries;
		}

		const entries = await fs.promises.readdir(searchDir, { withFileTypes: true });
		this.#dirCache.delete(searchDir);
		this.#dirCache.set(searchDir, { entries, timestamp: now });
		evictOldest(this.#dirCache, DIR_CACHE_MAX, DIR_CACHE_EVICT);

		return entries;
	}

	// Get file/directory suggestions for a given path prefix
	async #getFileSuggestions(prefix: string): Promise<AutocompleteItem[]> {
		try {
			let searchDir: string;
			let searchPrefix: string;
			const { rawPrefix, isAtPrefix, isQuotedPrefix } = parsePathPrefix(prefix);
			let expandedPrefix = rawPrefix;

			// Normalize backslashes to forward slashes so Windows native paths
			// (C:\tmp\foo) work with the /-based splitting/joining below.
			expandedPrefix = expandedPrefix.replace(/\\/g, "/");

			// Capture the pre-expansion prefix so root checks can still
			// detect bare "~" and "~/" after #expandHomePath rewrites them.
			const preExpand = expandedPrefix;

			// Handle home directory expansion
			if (expandedPrefix.startsWith("~")) {
				expandedPrefix = this.#expandHomePath(expandedPrefix);
			}

			const isRootPrefix =
				preExpand === "" ||
				preExpand === "./" ||
				preExpand === "../" ||
				preExpand === "~" ||
				preExpand === "~/" ||
				preExpand === "/" ||
				(isAtPrefix && preExpand === "");

			if (isRootPrefix) {
				// Complete from specified position
				if (expandedPrefix.startsWith("~") || path.isAbsolute(expandedPrefix)) {
					searchDir = expandedPrefix;
				} else {
					searchDir = path.join(this.#basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else if (expandedPrefix.endsWith("/")) {
				// If prefix ends with /, show contents of that directory
				if (expandedPrefix.startsWith("~") || path.isAbsolute(expandedPrefix)) {
					searchDir = expandedPrefix;
				} else {
					searchDir = path.join(this.#basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else {
				// Split into directory and file prefix
				const dir = path.dirname(expandedPrefix);
				const file = path.basename(expandedPrefix);
				if (expandedPrefix.startsWith("~") || path.isAbsolute(expandedPrefix)) {
					searchDir = dir;
				} else {
					searchDir = path.join(this.#basePath, dir);
				}
				searchPrefix = file;
			}

			const entries = await this.#getCachedDirEntries(searchDir);
			const suggestions: AutocompleteItem[] = [];

			const lowerSearchPrefix = searchPrefix.toLowerCase();
			const matched = entries.filter(
				entry =>
					entry.name !== ".git" &&
					!isOsJunkName(entry.name) &&
					entry.name.toLowerCase().startsWith(lowerSearchPrefix),
			);
			// Directory flag per match; symlinks are stat'ed concurrently to learn whether
			// they point at a directory. `null` drops a broken symlink, a file deleted
			// between readdir and stat, or a permission error.
			const directoryFlags = await Promise.all(
				matched.map(entry =>
					!entry.isDirectory() && entry.isSymbolicLink()
						? fs.promises.stat(path.join(searchDir, entry.name)).then(
								stats => stats.isDirectory(),
								() => null,
							)
						: entry.isDirectory(),
				),
			);

			for (let index = 0; index < matched.length; index++) {
				const isDirectory = directoryFlags[index];
				if (typeof isDirectory !== "boolean") continue;
				const entry = matched[index]!;

				let relativePath: string;
				const name = entry.name;
				const displayPrefix = rawPrefix.replace(/\\/g, "/");

				if (displayPrefix.endsWith("/")) {
					// If prefix ends with /, append entry to the prefix
					relativePath = displayPrefix + name;
				} else if (displayPrefix.includes("/")) {
					// Preserve ~/ format for home directory paths
					if (displayPrefix.startsWith("~/")) {
						const homeRelativeDir = displayPrefix.slice(2); // Remove ~/
						const dir = path.dirname(homeRelativeDir);
						relativePath = `~/${dir === "." ? name : path.join(dir, name)}`;
					} else if (path.isAbsolute(displayPrefix)) {
						// Absolute path — covers both /unix/paths and Windows C:/drive/paths.
						// Use string concat with / instead of path.join (which uses platform-native
						// separators and produces drive-relative results like "C:alpha" when
						// dirname returns "C:" without a trailing slash).
						const dir = displayPrefix.slice(0, displayPrefix.lastIndexOf("/"));
						relativePath = dir === "" || dir === "/" ? `/${name}` : `${dir}/${name}`;
					} else {
						relativePath = path.join(path.dirname(displayPrefix), name);
						if (displayPrefix.startsWith("./") && !relativePath.startsWith("./")) {
							relativePath = `./${relativePath}`;
						}
					}
				} else {
					// For standalone entries, preserve ~/ if original prefix was ~/
					if (displayPrefix.startsWith("~")) {
						relativePath = `~/${name}`;
					} else {
						relativePath = name;
					}
				}

				// Normalize backslashes to forward slashes so suggestions are consistent
				// with the user's input (which uses / on all platforms) and work correctly
				// when inserted back into the editor. Forward slashes are valid on Windows.
				relativePath = relativePath.replace(/\\/g, "/");
				const pathValue = isDirectory ? `${relativePath}/` : relativePath;
				const value = buildCompletionValue(pathValue, {
					isDirectory,
					isAtPrefix,
					isQuotedPrefix,
				});

				const parentDir = path.posix.dirname(relativePath);
				suggestions.push({
					value,
					label: name + (isDirectory ? "/" : ""),
					iconName: isDirectory ? "folder" : "file",
					...(parentDir !== "." && { nativeDetail: parentDir }),
				});
			}

			// Sort directories first, then alphabetically
			suggestions.sort((a, b) => {
				const aIsDir = a.value.endsWith("/");
				const bIsDir = b.value.endsWith("/");
				if (aIsDir && !bIsDir) return -1;
				if (!aIsDir && bIsDir) return 1;
				return a.label.localeCompare(b.label);
			});

			return suggestions;
		} catch {
			// Directory doesn't exist or not accessible
			return [];
		}
	}

	async #getFuzzyFileSuggestions(
		query: string,
		options: { isQuotedPrefix: boolean; signal?: AbortSignal },
	): Promise<AutocompleteItem[]> {
		try {
			const scopedQuery = await this.#resolveScopedFuzzyQuery(query);
			if (options.signal?.aborted) return [];
			const searchPath = scopedQuery?.baseDir ?? this.#basePath;
			const fuzzyQuery = scopedQuery?.query ?? query;
			const result = await fuzzyFind(buildAutocompleteFuzzyDiscoveryProfile(fuzzyQuery, searchPath, options.signal));
			const lowerQuery = fuzzyQuery.toLowerCase();
			const filteredMatches = result.matches.filter(entry => {
				const p = entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
				const normalized = p.replaceAll("\\", "/");
				if (/(^|\/)\.git(\/|$)/.test(normalized)) {
					return false;
				}
				return lowerQuery.length === 0 || subsequenceMatch(lowerQuery, normalized.toLowerCase());
			});
			// `fuzzyFind` is already capped via `maxResults` in
			// `buildAutocompleteFuzzyDiscoveryProfile`; no extra slice here.
			const topEntries = filteredMatches;
			const suggestions: AutocompleteItem[] = [];
			for (const { path: entryPath, isDirectory } of topEntries) {
				const pathWithoutSlash = isDirectory ? entryPath.slice(0, -1) : entryPath;
				const displayPath = scopedQuery
					? this.#scopedPathForDisplay(scopedQuery.displayBase, pathWithoutSlash)
					: pathWithoutSlash;
				const entryName = path.basename(pathWithoutSlash);
				const completionPath = isDirectory ? `${displayPath}/` : displayPath;
				const value = buildCompletionValue(completionPath, {
					isDirectory,
					isAtPrefix: true,
					isQuotedPrefix: options.isQuotedPrefix,
				});
				const parentDir = path.posix.dirname(displayPath);
				suggestions.push({
					value,
					label: entryName + (isDirectory ? "/" : ""),
					description: displayPath,
					iconName: isDirectory ? "folder" : "file",
					nativeDetail: parentDir === "." ? "" : parentDir,
				});
			}
			return suggestions;
		} catch {
			return [];
		}
	}

	async getForceFileSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		if (signal?.aborted) return null;
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		if (!this.#canCompleteFilesOnTab(lines, cursorLine, textBeforeCursor)) return null;

		// Force extract path prefix - this will always return something
		const pathMatch = extractPathPrefix(textBeforeCursor, true);
		if (pathMatch !== null) {
			const suggestions = await this.#getFileSuggestions(pathMatch);
			if (suggestions.length === 0) return null;

			return {
				items: suggestions,
				prefix: pathMatch,
			};
		}

		return null;
	}

	// Check if we should trigger file completion (called on Tab key)
	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		return this.#canCompleteFilesOnTab(lines, cursorLine, textBeforeCursor);
	}

	#canCompleteFilesOnTab(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
		return (
			!isTypingSlashCommandName(textBeforeCursor) && this.#allowsFileArguments(lines, cursorLine, textBeforeCursor)
		);
	}

	#allowsFileArguments(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
		const start = findLeadingSlashCommandStart(textBeforeCursor);
		if (start === null || hasPromptTextBeforeSlash(lines, cursorLine, textBeforeCursor, start)) return true;
		const name = slashCommandName(textBeforeCursor.slice(start));
		const command = name === undefined ? undefined : this.#commands.find(cmd => commandMatchesNameOrAlias(cmd, name));
		return !command || !("allowFileArgs" in command) || command.allowFileArgs !== false;
	}

	/** Get inline hint text for slash commands with subcommand hints */
	getInlineHint(lines: string[], cursorLine: number, cursorCol: number): string | null {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		const slashStart = findLeadingSlashCommandStart(textBeforeCursor);
		if (slashStart === null) return null;

		const commandText = textBeforeCursor.slice(slashStart);
		const spaceIndex = commandText.indexOf(" ");
		if (spaceIndex === -1) return null;

		const commandName = commandText.slice(1, spaceIndex);
		const argumentText = commandText.slice(spaceIndex + 1);

		const command = this.#commands.find(cmd => commandMatchesNameOrAlias(cmd, commandName));

		if (!command || !("getInlineHint" in command) || !command.getInlineHint) {
			return null;
		}

		return command.getInlineHint(argumentText);
	}
	/** A later slash in a submitted command belongs to its argument text, not a draft action. */
	#allowsDraftActions(lines: string[], cursorLine: number): boolean {
		for (let i = 0; i <= cursorLine; i++) {
			const first = lines[i]?.trimStart();
			if (!first) continue;
			const command = /^\/(\S+)(?:\s|$)/.exec(first)?.[1];
			return (
				!command ||
				!this.#commands.some(
					cmd => commandMatchesNameOrAlias(cmd, command) && (!("allowArgs" in cmd) || cmd.allowArgs !== false),
				)
			);
		}
		return true;
	}

	#midPromptSlashSuggestions(lines: string[], cursorLine: number, textBeforeCursor: string, nameStart: number | null) {
		if (nameStart === null) {
			const arg = getMidPromptSlashArgument(lines, cursorLine, textBeforeCursor);
			if (!arg) return null;
			const cmd = this.#commands.find(command => commandMatchesNameOrAlias(command, arg.commandName));
			if (!cmd || !("getInlineArgumentCompletions" in cmd) || !cmd.getInlineArgumentCompletions) return null;
			if (!this.#allowsDraftActions(lines, cursorLine)) return null;
			const items = cmd.getInlineArgumentCompletions(arg.argumentPrefix);
			return items?.length ? { items, prefix: arg.prefix } : null;
		}
		const slashToken = textBeforeCursor.slice(nameStart);
		const allowActions =
			slashToken.length > 1 &&
			!/\S/.test(lines[cursorLine]?.charAt(textBeforeCursor.length) ?? "") &&
			this.#allowsDraftActions(lines, cursorLine);
		const items = buildSlashCommandCompletions(
			this.#commands,
			slashToken.slice(1).toLowerCase(),
			this.#commandUsage,
			undefined,
			allowActions ? "skills-and-actions" : "skills",
		);
		return items.length ? { items, prefix: slashToken } : null;
	}

	trySyncMidPromptSlashCompletion(lines: string[], cursorLine: number, cursorCol: number) {
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const start = midPromptSlashStart(lines, cursorLine, textBeforeCursor);
		return this.#midPromptSlashSuggestions(lines, cursorLine, textBeforeCursor, start);
	}

	trySyncSlashCompletion(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null {
		const slashStart = findLeadingSlashCommandStart(textBeforeCursor);
		if (slashStart === null) return null;
		const commandText = textBeforeCursor.slice(slashStart);
		if (commandText.includes(" ")) return null; // Only complete command name, not args

		const lowerPrefix = commandText.slice(1).toLowerCase();
		const matches = this.#submittedSlashCompletions(lowerPrefix);

		if (matches.length === 0) return null;
		// Mirror `getSuggestions`: preserve leading whitespace so the editor's
		// sync apply path passes the full text-before-cursor through.
		return { items: matches, prefix: textBeforeCursor };
	}
}
