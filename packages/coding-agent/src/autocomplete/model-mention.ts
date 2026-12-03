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
import { supportedModelSpeeds } from "../config/service-tier";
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
	/** Configured role ids and their raw configured values, for `@role` rows. */
	roles?: () => ReadonlyArray<{ role: string; name: string; value: string }>;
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
	const typedSuffix = suffix ? suffix.literal.slice(base.length) : "";
	const rows: AutocompleteItem[] = [];
	for (const { role, name, value } of list) {
		if (needle && !role.toLowerCase().startsWith(needle)) continue;
		rows.push({
			value: `@${role}${typedSuffix}`,
			label: `@${role}`,
			description: `${name} → ${value}`,
			icon: currentTheme().symbols.symbol("mention.model"),
			iconName: "model",
		});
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
 * kind `suffix.fixed` already names. Drops rows whose selector, or the `:<effort>` selector they
 * dispatch, is an `available` model id: the mention would resolve to that literal model instead.
 */
export function modelSuffixCompletions(
	model: Model,
	selector: string,
	suffix: MentionModelSuffix,
	available: ReadonlySet<string> | undefined,
): ModelSuffixCompletion[] {
	const { typed, fixed } = suffix;
	const completions: ModelSuffixCompletion[] = [];
	const add = (keyword: string, modifiers: ModelMentionModifiers) => {
		if (!keyword.startsWith(typed)) return;
		const canonical = withMentionModifiers(selector, modifiers);
		const dispatch = withMentionModifiers(selector, { effort: modifiers.effort });
		if (available?.has(canonical) || (dispatch !== selector && available?.has(dispatch))) return;
		completions.push({ selector: canonical, modifiers, keyword });
	};
	if (fixed?.kind !== "effort") {
		const speed = fixed?.speed;
		for (const effort of getSupportedEfforts(model)) add(effort, { effort, speed });
	}
	if (fixed?.kind !== "speed") {
		const effort = fixed?.effort;
		for (const speed of supportedModelSpeeds(model)) add(speed, { effort, speed });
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
	const roles = (): ReadonlyArray<{ role: string; name: string; value: string }> => {
		const rows: Array<{ role: string; name: string; value: string }> = [];
		for (const role of host.source.knownRoleIds) {
			const value = host.source.getModelRole(role);
			if (!value) continue;
			const info = host.source.getRoleInfo(role);
			if (info.hidden) continue;
			rows.push({ role, name: info.name, value });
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
