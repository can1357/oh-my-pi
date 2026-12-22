/**
 * Shared types for the unified `@` / `^` / `#<N>` mention palette engine.
 *
 * Every category source implements {@link MentionSource}, returning ranked items
 * alongside a normalized {@link MatchTier} so the Intent Arbiter keeps Files on
 * top while letting explicit namespaces (`@m:`, `@chat:`, …)
 * and unambiguous strong matches shine cleanly.
 */
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { RichTextAtom, TspPickerColumn, TspPickerGroup, TspPickerItem } from "@oh-my-pi/pi-wire";
import type { ModelSpeed } from "../../config/service-tier";
import type { ModelMentionModifier } from "../../session/model-mention-syntax";
import type { AutocompleteItem } from "../autocomplete";

/**
 * Built-in mention categories, with Files first by default. `vcs` holds repository refs and GitHub
 * items alike; `integrations` holds MCP resources and mentionable eval preludes (computer, browser).
 */
export type MentionCategoryId = "files" | "models" | "chat" | "vcs" | "integrations" | "ssh" | "secrets";

/** Canonical display order: Files always lead unless another scope is locked or clearly wins. */
export const MENTION_CATEGORY_ORDER: readonly MentionCategoryId[] = [
	"files",
	"models",
	"chat",
	"vcs",
	"integrations",
	"ssh",
	"secrets",
];

/**
 * Normalized match strength across heterogeneous sources. Lower is stronger.
 * Sources keep their own domain ranker internally and emit a tier solely for
 * cross-category arbitration and noise suppression.
 */
export const MATCH_TIER = {
	SyntaxLock: 0,
	Exact: 1,
	Strong: 2,
	Medium: 3,
	Weak: 4,
	None: 5,
} as const;

export type MatchTier = (typeof MATCH_TIER)[keyof typeof MATCH_TIER];

/** A scope of the palette's scope bar: one category the user can lock a mention to. */
export type MentionScopeId = "files" | "models" | "chat" | "git" | "integrations" | "ssh" | "secrets";

/**
 * What a Git mention narrows to: one kind of repository ref, one kind of GitHub item, or `github`
 * for pull requests and issues together (`#123`, `@#`, `@git:#`).
 */
export type MentionSubKind = "branch" | "commit" | "tag" | "diff" | "pr" | "issue" | "github";

/** Parsed state of the mention token currently under the composer caret. */
export interface MentionQuery {
	/** Opening sigil that triggered this mention (`@`, `^`, or `#` for `#<N>`). */
	readonly trigger: "@" | "^" | "#";
	/** Exact buffer substring from trigger start to caret (used for replacement). */
	readonly prefix: string;
	/** Effective search query after stripping the trigger, namespace, and typed suffixes. */
	readonly query: string;
	/** Raw body immediately after the trigger character(s), before namespace stripping. */
	readonly rawBody: string;
	/** Unambiguous syntactic lock (`^`, `#123`, `@m:`, `@./`, `@#42`, …). */
	readonly syntaxLock?: MentionCategoryId;
	/** Explicit sub-kind filter (`@git:branch:`, `@git:pr:`, `@git:#`, `pr #123`, …). */
	readonly subKind?: MentionSubKind;
	/** Whether the `@` token opened with a double quote (`@"…`). */
	readonly quoted?: boolean;
	/** Preserved `:line` or `:start-end` suffix on a file mention. */
	readonly fileLineSuffix?: string;
	/** Typed `:<effort>`/`:<speed>` suffix on a model mention. */
	readonly modelSuffix?: MentionModelSuffix;
}

/** The modifier suffix being typed on a model mention (`opus:high:f`). */
export interface MentionModelSuffix {
	/** Lowercased fragment after the last colon: `""` right after `:`, `"f"` for `:f`. */
	readonly typed: string;
	/** Complete effort or speed segment before it (`high`); completions skip its kind. */
	readonly fixed?: ModelMentionModifier;
	/** The whole model body as typed (`opus:high:f`), matched against literal ids that contain colons. */
	readonly literal: string;
}

/** Interactive thinking-effort metadata attached to model mention items. */
export interface MentionModelEffort {
	/** Canonical `provider/id` selector without effort suffix. */
	readonly selector: string;
	/** Human-readable model display name. */
	readonly displayName: string;
	/** Supported effort steps in low→high order. */
	readonly supported: readonly Effort[];
	/** Effort preselected from inline `:level`, or `"auto"` when none was typed. */
	readonly selected: Effort | "auto";
	/** Provider id shown as dim context beside the effort slider. */
	readonly provider: string;
	/** Tagged speed the row inserts; kept when the slider changes the effort. */
	readonly speed?: ModelSpeed;
}

/** One candidate item emitted by a {@link MentionSource}. */
export interface MentionItem extends AutocompleteItem {
	readonly category: MentionCategoryId;
	readonly tier: MatchTier;
	/** Canonical token written into the draft on accept (`^provider/id`, `@path`, `agent://<pid>`, `session://…`, `git://…`, `pr://…`). */
	readonly insertText: string;
	/** Append a trailing space after `insertText` (false for directories and `@category:` shortcuts). */
	readonly appendSpace?: boolean;
	/** Directory entry that keeps completion open after acceptance. */
	readonly isDirectory?: boolean;
	/** Category jump row that chains straight into that scope. */
	readonly isNamespaceShortcut?: boolean;
	/** Native Tern picker row representation. */
	readonly pickerItem: TspPickerItem;
	/** Present on model rows so the contextual thinking-effort slider renders. */
	readonly modelEffort?: MentionModelEffort;
	/** Structured secret reference to insert instead of the row's plaintext token. Contains no value. */
	readonly secretAtom?: Extract<RichTextAtom, { type: "secret" }>;
}

/** Result returned by one source for a single query. */
export interface MentionSourceResult {
	readonly category: MentionCategoryId;
	readonly items: readonly MentionItem[];
	readonly bestTier: MatchTier;
	/** Total matches before per-source display slicing. */
	readonly total: number;
	/** Source still has an in-flight async pass. */
	readonly loading?: boolean;
	/** False when this category does not apply (e.g. Git outside a repo). */
	readonly available: boolean;
}

/** Metadata describing one registered mention category. */
export interface MentionSourceMeta {
	readonly id: MentionCategoryId;
	readonly label: string;
}

/**
 * A half of a category several queriers answer together, without its own `id`/`label`: the
 * composite source presents them as one. Results must carry the composite's category.
 */
export interface MentionPart {
	/** Synchronous Tier 0 / warm-cache query. Must be fast (<2ms) and never throw. */
	querySync(q: MentionQuery): MentionSourceResult;
	/** Optional cancellable async refinement (Tier 1 / Tier 2). */
	queryAsync?(
		q: MentionQuery,
		signal: AbortSignal,
		onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null>;
	/** Optional non-blocking background cache warm. `signal` aborts when the owner stops: a warm that started a process ends it then. */
	warm?(signal: AbortSignal): void;
}

/** Pluggable mention source participating in the unified selector. */
export interface MentionSource extends MentionSourceMeta, MentionPart {}

/** One scope of the palette's scope bar, as the picker draws it. */
export interface MentionScopeView {
	readonly id: MentionScopeId;
	readonly label: string;
	/** Native icon name. */
	readonly icon: string;
	/** The matches of its category for the current query, when there are 1..99. */
	readonly count?: number;
}

/** Structured palette payload attached to {@link AutocompleteSuggestions} for unified mentions. */
export interface MentionPaletteView {
	/** The category that took over the palette: a syntax lock (`@m:`, `^`, `#123`) or a clear winner. */
	readonly lockedScope?: MentionCategoryId;
	/** The scopes of the registered categories, in the order Tab walks them. */
	readonly scopes: readonly MentionScopeView[];
	/**
	 * The scope the mention is explicitly in: its `@<namespace>:` token, the files lock, `^`, `#123`
	 * or path syntax. A clear winner taking over the list is not one.
	 */
	readonly scope?: MentionScopeId;
	/** What is typed after the trigger and any `@<namespace>:` token (`@m:opus:high` → `opus:high`). */
	readonly typed: string;
	readonly columns: readonly TspPickerColumn[];
	readonly pickerItems: readonly TspPickerItem[];
	readonly order: readonly (string | TspPickerGroup)[];
	readonly loading: boolean;
	readonly query: string;
	readonly prefix: string;
	readonly trigger: "@" | "^" | "#";
}

/** The strongest match tier among `items` (`MATCH_TIER.None` when empty): a source result's `bestTier`. */
export function bestMatchTier(items: readonly MentionItem[]): MatchTier {
	return items.reduce<MatchTier>((best, item) => (item.tier < best ? item.tier : best), MATCH_TIER.None);
}

/**
 * Build a source result from matches already ranked best-first: shows the first `limit`, takes
 * `bestTier` from the shown items, and counts every match in `total`.
 */
export function rankedSourceResult(
	category: MentionCategoryId,
	ranked: readonly { readonly item: MentionItem }[],
	limit: number,
	status: { readonly loading?: boolean; readonly available: boolean },
): MentionSourceResult {
	const items = ranked.slice(0, limit).map(entry => entry.item);
	return { category, items, bestTier: bestMatchTier(items), total: ranked.length, ...status };
}
