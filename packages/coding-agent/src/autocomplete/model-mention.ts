/**
 * `^` model mention completion in the prompt: picker-ranked model candidates
 * for the token after `^`, effort and speed rows (`^model:high`, `^model:high:fast`),
 * and applying the picked selector.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	buildSearchAffinity,
	buildSessionModelScope,
	type ModelBrowserItem,
	type ModelBrowserRegistry,
	type ModelBrowserSource,
	ModelItemRanker,
} from "../modes/view-model/overlays/model-browser";
import { bindConfiguredLeaf, resolveRoleChainLeaves } from "../config/model-resolver";
import { supportedModelSpeeds } from "../config/service-tier";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { AUTO_THINKING, parseEffort } from "../thinking/levels";
import {
	type ModelMentionModifiers,
	modelMentionDisplayName,
	modelMentionName,
	withMentionModifiers,
} from "../session/model-mention-syntax";
import type { AutocompleteItem, ModelMentionCompletion } from "./autocomplete";
import { splitModelSuffix } from "./mentions/parse";
import type { MentionModelSuffix } from "./mentions/types";
import { MODEL_MENTION_CONTEXT_RE } from "./tokens";

const MAX_MODEL_MENTION_SUGGESTIONS = 20;
const MAX_EFFORT_CANDIDATE_MODELS = 3;

/**
 * Supplies picker-ranked model candidates for the query after `^`. `availableModelIds`
 * lists every available model's selector, in or out of the picker scope. `retryDiscovery`
 * retries failed provider discovery and returns the pass that may add candidates, if any.
 */
export type ModelMentionCandidateSource = ((query: string) => ReadonlyArray<ModelBrowserItem>) & {
	availableModelIds?: () => ReadonlySet<string>;
	retryDiscovery?: () => Promise<void> | undefined;
	/** Configured role ids, raw configured values, and chain-resolved targets, for `@role` rows. */
	roles?: () => ReadonlyArray<{
		role: string;
		name: string;
		value: string;
		target?: ModelBrowserItem;
		inherited?: ModelMentionModifiers;
	}>;
};

/**
 * Role rows for the `^` menu: one per configured role whose name matches the `@`-typed query.
 * Rows are insertion text only — a role whose model is unavailable inserts a mention that
 * simply never resolves, the same failure mode as a hand-typed selector; validation lives
 * exclusively in `ModelMentionRegistry.resolve`.
 */
function roleRows(query: string, candidates: ModelMentionCandidateSource): AutocompleteItem[] {
	const list = candidates.roles?.();
	if (!list || list.length === 0) return [];
	const trimmed = query.trim();
	const { base, suffix } = splitModelSuffix(trimmed);
	// Roles surface only for an explicit `@` query or a bare one; a concrete-model query
	// (`opus`, `anthropic/x`) stays purely models so roles never crowd out ids.
	if (base && !base.startsWith("@")) return [];
	const needle = base.startsWith("@") ? base.slice(1).toLowerCase() : "";
	const rows: AutocompleteItem[] = [];
	for (const { role, name, value, target, inherited } of list) {
		if (needle && !role.toLowerCase().startsWith(needle)) continue;
		// Modifier fragments complete canonically against the role's chain-resolved target
		// model: `^@worker:h` offers `@worker:high`, never the unresolvable partial the user
		// typed. Without a target the role cannot complete modifiers at all, and a fragment
		// nothing completes falls back to the bare role so accepting always inserts a
		// mention the registry can resolve.
		const completions =
			suffix && target
				? modelSuffixCompletions(
						target.model,
						`@${role}`,
						suffix,
						candidates.availableModelIds?.(),
						true,
						target.selector,
						inherited,
					)
				: [];
		const insertions = completions.length > 0 ? completions.map(completion => completion.selector) : [`@${role}`];
		for (const insertion of insertions) {
			rows.push({
				value: insertion,
				label: insertion,
				description: `${name} → ${value}`,
				icon: currentTheme().symbols.symbol("mention.model"),
				iconName: "model",
			});
		}
	}
	return rows;
}

/** Model catalog that can retry provider discovery which failed earlier in the session. */
export interface DiscoveryRetryRegistry extends ModelBrowserRegistry {
	/** Start a due discovery retry; returns the pass to wait for, or `undefined` when none is due. */
	retryUnavailableDiscovery(): Promise<void> | undefined;
}

/** Whether an autocomplete prefix belongs to a model mention. */
export function isModelMentionPrefix(prefix: string): boolean {
	return prefix.startsWith("^");
}

/** One modifier completion for a model: its canonical selector, modifiers, and the keyword that completed the typed fragment. */
export interface ModelSuffixCompletion {
	readonly selector: string;
	readonly modifiers: ModelMentionModifiers;
	readonly keyword: string;
}

/**
 * Efforts, then speeds, of the model at `selector` that complete `suffix.typed`, keeping the
 * kind `suffix.fixed` already names. `:auto` is a valid effort completion everywhere — it
 * clears a chain-configured effort rather than naming one — and a fixed auto effort is
 * preserved in the canonical spelling (`@role:auto:fast`), never dropped to absence.
 * Drops rows whose selector, or the `:<effort>` selector they dispatch, is an `available`
 * model id: the mention would resolve to that literal model instead.
 */
export function modelSuffixCompletions(
	model: Model,
	selector: string,
	suffix: MentionModelSuffix,
	available: ReadonlySet<string> | undefined,
	/** Offer `:auto` as an effort candidate. Meaningful for role rows, where a chain may
	 * carry a configured effort to clear; noise for direct models with nothing to clear.
	 * A fixed auto the user already typed is preserved either way. */
	offerAuto?: boolean,
	/** The concrete selector completions resolve to, when it differs from the insertion
	 * prefix — role rows insert `@role` but resolve through the target's selector, so
	 * literal-id collision checks must run against the target spelling or a row can
	 * advertise a mention validation later refuses. Defaults to `selector`. */
	resolveSelector?: string,
	/** Modifiers the resolution chain settles when the mention does not type them —
	 * a role's configured effort/speed. Collision checks compose each completion over
	 * these exactly as resolution does, because the registered selector is what
	 * literal-id binding sees: `worker: "d/r:high"` resolving `@worker:fast` registers
	 * `d/r:high:fast`, and `:auto` — presence without payload — drops out of the
	 * registered spelling entirely. */
	inherited?: ModelMentionModifiers,
): ModelSuffixCompletion[] {
	const { typed, fixed } = suffix;
	const resolved = resolveSelector ?? selector;
	const completions: ModelSuffixCompletion[] = [];
	const add = (keyword: string, modifiers: ModelMentionModifiers, autoEffort: boolean) => {
		if (!keyword.startsWith(typed)) return;
		// `auto` is presence without payload: the insertion spelling must keep `:auto`
		// verbatim or accepting the row silently re-inherits the effort the user explicitly
		// cleared. The RESOLVED spelling drops it — resolution registers canonical
		// modifiers only — so collision checks compose the merged modifiers resolution
		// will actually see: a typed position wins its kind, an untyped position inherits,
		// and auto contributes absence.
		let canonical = selector;
		if (autoEffort) canonical += `:${AUTO_THINKING}`;
		else if (modifiers.effort) canonical += `:${modifiers.effort}`;
		if (modifiers.speed) canonical += `:${modifiers.speed}`;
		const mergedEffort = autoEffort ? undefined : (modifiers.effort ?? inherited?.effort);
		const mergedSpeed = modifiers.speed ?? inherited?.speed;
		const resolvedCanonical = withMentionModifiers(resolved, { effort: mergedEffort, speed: mergedSpeed });
		const dispatch = withMentionModifiers(resolved, { effort: mergedEffort });
		// Collision checks run against the spellings resolution produces: the registered
		// canonical, and the intermediate effort-canonical parsing exact-binds after
		// peeling the speed. Either one spelling a literal id — other than the resolution
		// base itself, whose bare binding is the mention's natural outcome — means the
		// row inserts a mention that binds, or validation refuses, the wrong model.
		if (resolvedCanonical !== resolved && available?.has(resolvedCanonical)) return;
		if (dispatch !== resolved && available?.has(dispatch)) return;
		completions.push({ selector: canonical, modifiers, keyword });
	};
	// A fixed effort segment carries auto as kind-without-payload; concrete efforts carry
	// their level. Both pin the effort position of every completion generated here.
	const fixedAuto = fixed?.kind === "effort" && fixed.effort === undefined;
	if (fixed?.kind !== "effort") {
		const speed = fixed?.speed;
		for (const effort of getSupportedEfforts(model)) add(effort, { effort, speed }, false);
		if (offerAuto) add(AUTO_THINKING, { speed }, true);
	}
	if (fixed?.kind !== "speed") {
		const effort = fixed?.effort;
		for (const speed of supportedModelSpeeds(model)) add(speed, { effort, speed }, fixedAuto);
	}
	return completions;
}
function mentionRow(value: string, description: string): AutocompleteItem {
	return { value, label: value, description, icon: currentTheme().symbols.symbol("mention.model"), iconName: "model" };
}

/**
 * Some provider model ids contain a colon or end in a level name (`qwen3:8b`, `glm-4.7:max`),
 * so literal matches are listed before level rows.
 */
function mentionRows(query: string, candidates: ModelMentionCandidateSource): AutocompleteItem[] {
	const roles = roleRows(query, candidates);
	const { base, suffix } = splitModelSuffix(query);
	if (suffix) {
		const available = candidates.availableModelIds?.();
		const levelRows: AutocompleteItem[] = [];
		for (const { selector, model } of candidates(base).slice(0, MAX_EFFORT_CANDIDATE_MODELS)) {
			for (const completion of modelSuffixCompletions(model, selector, suffix, available)) {
				levelRows.push(
					mentionRow(completion.selector, modelMentionName(modelMentionDisplayName(model), completion.modifiers)),
				);
			}
		}
		if (levelRows.length > 0) {
			const lowered = query.toLowerCase();
			const literalRows: AutocompleteItem[] = [];
			for (const item of candidates(query)) {
				if (literalRows.length === MAX_MODEL_MENTION_SUGGESTIONS) break;
				if (item.selector.toLowerCase().includes(lowered)) {
					literalRows.push(mentionRow(item.selector, modelMentionDisplayName(item.model)));
				}
			}
			const literalValues = new Set(literalRows.map(row => row.value));
			return [...roles, ...literalRows, ...levelRows.filter(row => !literalValues.has(row.value))];
		}
	}
	return [
		...roles,
		...candidates(query)
			.slice(0, MAX_MODEL_MENTION_SUGGESTIONS)
			.map(item => mentionRow(item.selector, modelMentionDisplayName(item.model))),
	];
}

/** Build model mention choices for the whitespace-delimited token at the cursor. */
export function getModelMentionSuggestions(
	textBeforeCursor: string,
	candidates: ModelMentionCandidateSource | undefined,
): ModelMentionCompletion {
	if (!candidates) return { kind: "unhandled" };
	const prefix = textBeforeCursor.match(MODEL_MENTION_CONTEXT_RE)?.[1];
	if (!prefix) return { kind: "unhandled" };
	// Discovery can produce the first match as well as extend an existing list.
	const pending = candidates.retryDiscovery?.();
	const items = mentionRows(prefix.slice(1), candidates).slice(0, MAX_MODEL_MENTION_SUGGESTIONS);
	return items.length > 0
		? { kind: "matched", suggestions: { items, prefix }, pending }
		: { kind: "no-match", pending };
}

/** Replace the live mention token with the selected canonical selector and a trailing space. */
export function applyModelMentionCompletion(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	item: AutocompleteItem,
	prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
	const currentLine = lines[cursorLine] ?? "";
	const textBeforeCursor = currentLine.slice(0, cursorCol);
	const liveMatch = textBeforeCursor.match(MODEL_MENTION_CONTEXT_RE);
	const livePrefix = liveMatch?.[1] ?? prefix;
	const prefixStart = liveMatch ? textBeforeCursor.length - livePrefix.length : Math.max(0, cursorCol - prefix.length);
	const replacement = `^${item.value} `;
	const newLines = [...lines];
	newLines[cursorLine] = currentLine.slice(0, prefixStart) + replacement + currentLine.slice(cursorCol);
	return { lines: newLines, cursorLine, cursorCol: prefixStart + replacement.length };
}

/**
 * Resolve a `^@role` mention's completion target: walk the chain from the role alias
 * itself — the same root `ModelMentionRegistry` uses when the mention resolves, so a
 * cycle in the role graph substitutes the same priority defaults in both places — and
 * bind the first available leaf through the shared configured-leaf binder. The chain's
 * settled modifiers come along, mirroring the registry's effort cascade: an outermost
 * hop suffix wins over the leaf-configured level, and `:auto`/`:inherit` mean no
 * explicit effort. Every completion surface composes typed overrides onto these, so
 * the settlement policy lives exactly once.
 */
export function resolveRoleMentionTarget<T>(
	role: string,
	source: ModelBrowserSource,
	lookup: (selector: string) => T | undefined,
): { target: T; inherited: ModelMentionModifiers } | undefined {
	for (const leaf of resolveRoleChainLeaves(`@${role}`, source) ?? []) {
		const binding = bindConfiguredLeaf(leaf.pattern, lookup);
		if (!binding) continue;
		const inherited: ModelMentionModifiers = {};
		if (binding.speed) inherited.speed = binding.speed;
		const winner = leaf.hopLevels.at(-1) ?? binding.configuredLevel;
		if (winner !== undefined && winner !== AUTO_THINKING && winner !== ThinkingLevel.Inherit) {
			const effort = parseEffort(winner);
			if (effort) inherited.effort = effort;
		}
		return { target: binding.target, inherited };
	}
	return undefined;
}

/**
 * Create a session-scoped model candidate lookup using picker ordering. The
 * scope and its prepared ranker are reused across queries until their inputs change.
 */
export function createModelMentionSource(host: {
	source: ModelBrowserSource;
	registry: DiscoveryRetryRegistry;
	scopedModels: () => ReadonlyArray<Model>;
}): ModelMentionCandidateSource {
	let ranker: ModelItemRanker | undefined;
	let rankerProviderOrder: readonly string[] | undefined;
	const rank = (query: string): ReadonlyArray<ModelBrowserItem> => {
		const scope = buildSessionModelScope(host.source, host.registry, host.scopedModels());
		if (!query.trim()) return scope.items;
		const providerOrder = host.source.modelProviderOrder;
		if (ranker?.items !== scope.items || rankerProviderOrder !== providerOrder) {
			ranker = new ModelItemRanker(scope.items, {
				roles: scope.roles,
				mruOrder: scope.mruOrder,
				affinity: buildSearchAffinity(providerOrder, scope.roles, scope.mruOrder),
			});
			rankerProviderOrder = providerOrder;
		}
		return ranker.rank(query);
	};
	let availableModels: readonly Model[] | undefined;
	let availableIds: ReadonlySet<string> = new Set();
	const availableModelIds = (): ReadonlySet<string> => {
		const models = host.registry.getAvailable();
		if (!sameModels(availableModels, models)) {
			availableModels = models;
			availableIds = new Set(models.map(model => `${model.provider}/${model.id}`));
		}
		return availableIds;
	};
	const roles = (): ReadonlyArray<{
		role: string;
		name: string;
		value: string;
		target?: ModelBrowserItem;
		inherited?: ModelMentionModifiers;
	}> => {
		const scope = buildSessionModelScope(host.source, host.registry, host.scopedModels());
		const itemBySelector = new Map(scope.items.map(item => [item.selector, item] as const));
		const rows: Array<{
			role: string;
			name: string;
			value: string;
			target?: ModelBrowserItem;
			inherited?: ModelMentionModifiers;
		}> = [];
		for (const role of host.source.knownRoleIds) {
			const value = host.source.getModelRole(role);
			if (!value) continue;
			const info = host.source.getRoleInfo(role);
			if (info.hidden) continue;
			// The row's target resolves through the shared chain settlement, exactly as
			// the mention registry will at accept time, so completions generate against
			// the model — and the inherited modifiers — the mention actually resolves to.
			const resolved = resolveRoleMentionTarget(role, host.source, selector => itemBySelector.get(selector));
			rows.push({
				role,
				name: info.name,
				value,
				...(resolved ? { target: resolved.target, inherited: resolved.inherited } : {}),
			});
		}
		return rows;
	};
	return Object.assign(rank, {
		availableModelIds,
		retryDiscovery: () => host.registry.retryUnavailableDiscovery(),
		roles,
	});
}

function sameModels(previous: readonly Model[] | undefined, next: readonly Model[]): boolean {
	if (previous === next) return true;
	if (!previous || previous.length !== next.length) return false;
	return previous.every((model, index) => model === next[index]);
}
