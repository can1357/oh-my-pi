/**
 * Unified mention source for models (+ thinking effort).
 *
 * Reuses the model browser's scope, search affinity, provider-scoped queries,
 * `ModelItemRanker`, role assignments, provider marks, and pricing facts so `@`
 * and `^` carry 100% of the model selector's intelligence synchronously on frame 0.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { bindConfiguredLeaf, resolveRoleChainLeaves } from "../../../config/model-resolver";
import {
	buildSearchAffinity,
	buildSessionModelScope,
	compactModelSearchText,
	type ModelBrowserItem,
	type ModelBrowserRoleInfo,
	type ModelBrowserSource,
	ModelItemRanker,
	ModelSearchIndex,
	parseProviderScopedQuery,
	pickerPrice,
	providerMark,
	type RoleAssignments,
	type SessionModelScope,
	thinkingDotToken,
} from "../../../modes/view-model/overlays/model-browser";
import {
	type ModelMentionModifiers,
	modelMentionDisplayName,
	modelMentionName,
	withMentionModifiers,
} from "../../../session/model-mention-syntax";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { AUTO_THINKING, parseEffort } from "../../../thinking/levels";
import { type DiscoveryRetryRegistry, modelSuffixCompletions } from "../../model-mention";
import {
	bestMatchTier,
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceResult,
} from "../types";

const MAX_MODEL_ITEMS = 25;
const MAX_EFFORT_CANDIDATE_MODELS = 3;

export interface ModelsMentionHost {
	readonly source: ModelBrowserSource;
	readonly registry: DiscoveryRetryRegistry;
	readonly scopedModels: () => ReadonlyArray<Model>;
}

function formatContextShort(tokens: number | null | undefined): string {
	if (!tokens || tokens <= 0) return "";
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
	}
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
	return String(tokens);
}

/** Collect role chips pointing at `model` (explicitly configured roles first). */
function roleChipsFor(
	selector: string,
	roles: RoleAssignments,
	source: ModelBrowserSource,
): Array<{ text: string; on?: boolean; auto?: boolean; dot?: string }> {
	const chips: Array<{ text: string; on?: boolean; auto?: boolean; dot?: string }> = [];
	for (const role of source.knownRoleIds) {
		const assignment = roles[role];
		if (!assignment || assignment.autoSelected) continue;
		const assignedSelector = `${assignment.model.provider}/${assignment.model.id}`;
		if (assignedSelector !== selector) continue;
		const info = source.getRoleInfo(role);
		if (info.hidden) continue;
		const dot = thinkingDotToken(assignment.thinkingLevel);
		chips.push({
			text: info.tag ?? role,
			on: true,
			...(dot ? { dot } : {}),
		});
		if (chips.length >= 2) break;
	}
	return chips;
}

/** Classify match tier for a ranked model hit so the Intent Arbiter can suppress weak noise. */
function classifyModelTier(query: string, item: ModelBrowserItem, matchedRole: boolean): MatchTier {
	const trimmed = query.trim();
	if (!trimmed) return MATCH_TIER.Medium;
	if (matchedRole) return MATCH_TIER.Exact;

	const scoped = parseProviderScopedQuery(trimmed);
	if (scoped) {
		const compactModel = compactModelSearchText(scoped.model);
		const compactId = compactModelSearchText(item.id);
		if (!compactModel || compactId === compactModel) return MATCH_TIER.Exact;
		if (compactId.startsWith(compactModel) || compactId.includes(compactModel)) return MATCH_TIER.Strong;
		return MATCH_TIER.Medium;
	}

	const qKey = compactModelSearchText(trimmed);
	const idKey = compactModelSearchText(item.id);
	const selKey = compactModelSearchText(item.selector);
	const nameKey = compactModelSearchText(item.model.name);
	if (qKey === idKey || qKey === selKey || qKey === nameKey) return MATCH_TIER.Exact;

	const lower = trimmed.toLowerCase();
	const lowerId = item.id.toLowerCase();
	const lowerName = item.model.name.toLowerCase();
	if (
		idKey.startsWith(qKey) ||
		nameKey.startsWith(qKey) ||
		lowerId.includes(`-${lower}`) ||
		lowerId.includes(`/${lower}`) ||
		lowerName.includes(` ${lower}`) ||
		lowerName.startsWith(lower)
	) {
		return MATCH_TIER.Strong;
	}
	if (idKey.includes(qKey) || selKey.includes(qKey) || nameKey.includes(qKey)) {
		return MATCH_TIER.Medium;
	}
	return MATCH_TIER.Weak;
}

function buildModelItem(
	item: ModelBrowserItem,
	tier: MatchTier,
	roles: RoleAssignments,
	source: ModelBrowserSource,
	modifiers: ModelMentionModifiers = {},
): MentionItem {
	const { effort, speed } = modifiers;
	const displayName = modelMentionDisplayName(item.model);
	const supported = getSupportedEfforts(item.model);
	const canonicalSelector = withMentionModifiers(item.selector, modifiers);
	const label = modelMentionName(displayName, modifiers);
	const ctx = formatContextShort(item.model.contextWindow);
	const price = pickerPrice(item.model);
	const chips = roleChipsFor(item.selector, roles, source);
	if (effort) {
		const dot = thinkingDotToken(effort);
		chips.push({ text: effort, on: true, ...(dot ? { dot } : {}) });
	}
	if (speed) chips.push({ text: speed, on: true });
	const facts: Record<string, string> = {};
	if (ctx) facts.meta = ctx;
	if (price) facts.right = price;

	return {
		category: "models",
		tier,
		value: canonicalSelector,
		insertText: `^${canonicalSelector}`,
		appendSpace: true,
		label: canonicalSelector,
		description: label,
		nativeDetail: item.provider,
		state: [ctx, price].filter(Boolean).join(" · ") || undefined,
		icon: currentTheme().symbols.symbol("mention.model"),
		iconName: "model",
		pickerItem: {
			id: `model:${canonicalSelector}`,
			label: displayName,
			detail: item.selector,
			mark: providerMark(item.provider),
			...(chips.length > 0 ? { chips } : {}),
			...(ctx || price ? { facts } : {}),
		},
		...(supported.length > 0
			? {
					modelEffort: {
						selector: item.selector,
						displayName,
						supported,
						selected: effort ?? AUTO_THINKING,
						provider: item.provider,
						...(speed ? { speed } : {}),
					},
				}
			: {}),
	};
}

/**
 * A `^@role` row: inserts the role mention itself (`^@swe`), which the mention registry
 * resolves to the role's configured model at its configured effort. The row shows the role
 * name with the concrete target so the user sees both the alias and what it currently means.
 */
function buildRoleMentionItem(
	role: string,
	info: ModelBrowserRoleInfo,
	browserItem: ModelBrowserItem,
	typedSuffix?: string,
): MentionItem {
	const displayName = modelMentionDisplayName(browserItem.model);
	const mention = `@${role}`;
	// Modifier suffixes ride the insertion canonically (`^@swe:h` completes to `@swe:high`):
	// the engine replaces the whole live token, so the row must carry the full completed
	// form or accepting it would drop the override and tag the configured effort instead.
	const insertion = typedSuffix ? `${mention}${typedSuffix}` : mention;
	const ctx = formatContextShort(browserItem.model.contextWindow);
	return {
		category: "models",
		tier: MATCH_TIER.Exact,
		value: insertion,
		insertText: `^${insertion}`,
		label: insertion,
		description: `${info.name} → ${browserItem.selector}`,
		nativeDetail: browserItem.provider,
		icon: currentTheme().symbols.symbol("mention.model"),
		iconName: "model",
		pickerItem: {
			id: `model-role:${insertion}`,
			label: `${insertion} · ${displayName}`,
			detail: browserItem.selector,
			mark: providerMark(browserItem.provider),
			...(ctx ? { facts: { meta: ctx } } : {}),
		},
	};
}

/**
 * Find the display model for a `^@role` row by walking the chain from the role alias
 * itself — the same root `ModelMentionRegistry` uses when the mention resolves, so a
 * cycle in the role graph substitutes the same priority defaults in both places.
 * Leaves bind through the shared configured-leaf binder, so the row can never
 * advertise a model strict parsing would reject at accept time.
 */
function roleTarget(
	role: string,
	source: ModelBrowserSource,
	items: ReadonlyMap<string, ModelBrowserItem>,
): { item: ModelBrowserItem; inherited: ModelMentionModifiers } | undefined {
	for (const leaf of resolveRoleChainLeaves(`@${role}`, source) ?? []) {
		const binding = bindConfiguredLeaf(leaf.pattern, selector => items.get(selector));
		if (!binding) continue;
		// Mirror the mention registry's effort cascade: an outermost hop suffix wins over
		// the leaf-configured level, and `:auto`/`:inherit` mean no explicit effort. What
		// the chain settles here is what every completion composes its typed overrides
		// onto — collision checks that skip it test spellings resolution never produces.
		const inherited: ModelMentionModifiers = {};
		if (binding.speed) inherited.speed = binding.speed;
		const winner = leaf.hopLevels.at(-1) ?? binding.configuredLevel;
		if (winner !== undefined && winner !== AUTO_THINKING && winner !== ThinkingLevel.Inherit) {
			const effort = parseEffort(winner);
			if (effort) inherited.effort = effort;
		}
		return { item: binding.target, inherited };
	}
	return undefined;
}

/**
 * Unified model + thinking mention source backed by the session's model browser scope
 * and `ModelItemRanker`. Exposes {@link hasProviderPrefix} for slash disambiguation.
 */
export class ModelsMentionSource implements MentionSource {
	readonly id = "models" as const;
	readonly label = "Models";

	readonly #host: ModelsMentionHost;
	#ranker?: ModelItemRanker;
	#searchIndex = new ModelSearchIndex();
	#rankerProviderOrder?: readonly string[];
	#providerCache?: { items: ReadonlyArray<ModelBrowserItem>; keys: ReadonlySet<string> };
	#availableCache?: { models: readonly Model[]; ids: ReadonlySet<string> };

	constructor(host: ModelsMentionHost) {
		this.#host = host;
	}

	#scope(): SessionModelScope {
		return buildSessionModelScope(this.#host.source, this.#host.registry, this.#host.scopedModels());
	}

	#getRanker(scope: SessionModelScope): ModelItemRanker {
		const providerOrder = this.#host.source.modelProviderOrder;
		if (this.#ranker?.items !== scope.items || this.#rankerProviderOrder !== providerOrder) {
			this.#ranker = new ModelItemRanker(scope.items, {
				roles: scope.roles,
				mruOrder: scope.mruOrder,
				affinity: buildSearchAffinity(providerOrder, scope.roles, scope.mruOrder),
			});
			this.#searchIndex = new ModelSearchIndex();
			this.#rankerProviderOrder = providerOrder;
		}
		return this.#ranker;
	}

	#availableIds(): ReadonlySet<string> {
		const models = this.#host.registry.getAvailable();
		if (
			this.#availableCache &&
			this.#availableCache.models.length === models.length &&
			this.#availableCache.models.every((m, i) => m === models[i])
		) {
			return this.#availableCache.ids;
		}
		const ids = new Set(models.map(m => `${m.provider}/${m.id}`));
		this.#availableCache = { models, ids };
		return ids;
	}

	/** Whether `head` prefixes any available model provider id (used to disambiguate `anthropic/…` vs `src/…`). */
	hasProviderPrefix(head: string): boolean {
		const key = compactModelSearchText(head);
		if (!key) return false;
		const scope = this.#scope();
		if (this.#providerCache?.items !== scope.items) {
			const keys = new Set<string>();
			for (const item of scope.items) keys.add(compactModelSearchText(item.provider));
			this.#providerCache = { items: scope.items, keys };
		}
		for (const providerKey of this.#providerCache.keys) {
			if (providerKey === key || providerKey.startsWith(key)) return true;
		}
		return false;
	}

	querySync(q: MentionQuery): MentionSourceResult {
		const scope = this.#scope();
		if (scope.items.length === 0) {
			return { category: "models", items: [], bestTier: MATCH_TIER.None, total: 0, available: false };
		}

		const ranker = this.#getRanker(scope);
		const trimmed = q.query.trim();

		// Bare query: return session scope items in MRU/role order.
		if (!trimmed && q.modelSuffix === undefined) {
			const items = scope.items
				.slice(0, MAX_MODEL_ITEMS)
				.map(item => buildModelItem(item, MATCH_TIER.Medium, scope.roles, this.#host.source));
			return {
				category: "models",
				items,
				bestTier: MATCH_TIER.Medium,
				total: scope.items.length,
				available: true,
			};
		}

		// Handle typed `:effort`/`:speed` suffixes (e.g. `@opus:h`, `^anthropic/claude-opus-4-6:high:f`),
		// keeping literal colon model ids (`qwen3:8b`, `glm-4.7:max`) ahead of modifier rows.
		const suffix = q.modelSuffix;
		if (suffix !== undefined && !(q.trigger === "^" && trimmed.startsWith("@"))) {
			const available = this.#availableIds();
			const baseCandidates = trimmed ? ranker.rank(trimmed, this.#searchIndex) : scope.items;
			const levelItems: MentionItem[] = [];
			for (const candidate of baseCandidates.slice(0, MAX_EFFORT_CANDIDATE_MODELS)) {
				for (const { modifiers, keyword } of modelSuffixCompletions(
					candidate.model,
					candidate.selector,
					suffix,
					available,
				)) {
					const tier =
						keyword === suffix.typed
							? MATCH_TIER.Exact
							: (Math.min(MATCH_TIER.Strong, classifyModelTier(trimmed, candidate, false)) as MatchTier);
					levelItems.push(buildModelItem(candidate, tier, scope.roles, this.#host.source, modifiers));
				}
			}
			const fullQuery = suffix.literal;
			const lowered = fullQuery.toLowerCase();
			const literalItems: MentionItem[] = [];
			for (const candidate of ranker.rank(fullQuery, this.#searchIndex)) {
				if (literalItems.length >= MAX_MODEL_ITEMS) break;
				if (!candidate.selector.toLowerCase().includes(lowered)) continue;
				literalItems.push(
					buildModelItem(
						candidate,
						classifyModelTier(fullQuery, candidate, false),
						scope.roles,
						this.#host.source,
					),
				);
			}
			if (levelItems.length > 0 || literalItems.length > 0) {
				const literalValues = new Set(literalItems.map(item => item.value));
				const combined = [...literalItems, ...levelItems.filter(item => !literalValues.has(item.value))].slice(
					0,
					MAX_MODEL_ITEMS,
				);
				const bestTier = bestMatchTier(combined);
				return {
					category: "models",
					items: combined,
					bestTier,
					total: combined.length,
					available: true,
				};
			}
		}

		// Check direct role alias matches (`@slow`, `@smol`, `@plan`, `@task`, …).
		const lowerQuery = trimmed.toLowerCase();
		const roleMatchedSelectors = new Set<string>();
		const roleItems: MentionItem[] = [];
		const itemBySelector = new Map<string, ModelBrowserItem>();
		for (const item of scope.items) itemBySelector.set(item.selector, item);
		const scoped = this.#host.scopedModels();
		const roleModels = scoped.length > 0 ? scoped : this.#host.registry.getAvailable();
		const roleItemBySelector = new Map<string, ModelBrowserItem>();
		for (const model of roleModels) {
			const selector = `${model.provider}/${model.id}`;
			if (!roleItemBySelector.has(selector)) {
				roleItemBySelector.set(selector, { provider: model.provider, id: model.id, model, selector });
			}
		}

		for (const role of this.#host.source.knownRoleIds) {
			const info = this.#host.source.getRoleInfo(role);
			if (info.hidden) continue;
			const tag = (info.tag ?? role).toLowerCase();
			const roleName = role.toLowerCase();
			// The `^` trigger narrows roles by prefix (`^@sw` → `@swe`); the unlocked `@` palette
			// keeps exact-only matching so role rows never crowd out workspace files.
			const matches =
				q.trigger === "^" && trimmed.startsWith("@")
					? roleName.startsWith(lowerQuery.slice(1))
					: roleName === lowerQuery || tag === lowerQuery;
			if (!matches) continue;
			const roleMention = q.trigger === "^" && trimmed.startsWith("@");
			const configured = roleMention ? this.#host.source.getModelRole(role) : undefined;
			const assignment = roleMention ? undefined : scope.roles[role];
			const resolved = roleMention
				? configured && roleTarget(role, this.#host.source, roleItemBySelector)
				: undefined;
			const browserItem = roleMention
				? resolved && resolved.item
				: assignment && itemBySelector.get(`${assignment.model.provider}/${assignment.model.id}`);
			if (!browserItem) continue;
			const selector = browserItem.selector;
			// `@`-trigger rows keep the legacy contract: the role names the model only, the
			// mention inherits session thinking, and one shared row covers roles pointing at the
			// same model. `^@role` rows insert the role mention itself, which resolves through
			// ModelMentionRegistry to the role's configured model AND its configured effort —
			// the point of naming the role rather than the model — so each role is its own row:
			// `@swe` at xhigh and `@terra` at high may share a model yet mean different work.
			if (roleMention) {
				roleMatchedSelectors.add(selector);
				// Modifier fragments complete canonically against the role's target model:
				// `^@worker:h` offers `@worker:high`, never the unresolvable partial the user
				// typed. When nothing completes the fragment, the bare role row remains so
				// accepting always inserts a mention the registry can resolve.
				const suffixCompletions = q.modelSuffix
					? modelSuffixCompletions(
							browserItem.model,
							`@${role}`,
							q.modelSuffix,
							this.#availableIds(),
							true,
							browserItem.selector,
							resolved ? resolved.inherited : undefined,
						)
					: [];
				if (q.modelSuffix && suffixCompletions.length > 0) {
					for (const completion of suffixCompletions) {
						roleItems.push(
							buildRoleMentionItem(role, info, browserItem, completion.selector.slice(role.length + 1)),
						);
					}
				} else {
					// No completable fragment: a garbage or absent suffix inserts the bare role,
					// so accepting always produces a mention the registry can resolve.
					roleItems.push(buildRoleMentionItem(role, info, browserItem));
				}
			} else if (!roleMatchedSelectors.has(selector)) {
				roleMatchedSelectors.add(selector);
				roleItems.push(buildModelItem(browserItem, MATCH_TIER.Exact, scope.roles, this.#host.source));
			}
		}

		const explicit = q.trigger === "^" || q.syntaxLock === "models" || trimmed.includes("/");
		const qCompact = compactModelSearchText(trimmed);
		const ranked = ranker.rank(trimmed, this.#searchIndex);
		const items: MentionItem[] = [...roleItems];
		for (const candidate of ranked) {
			if (items.length >= MAX_MODEL_ITEMS) break;
			if (roleMatchedSelectors.has(candidate.selector)) continue;
			// Under unlocked `@`, ignore provider-only matches (e.g. `@co` matching `openai-codex/*`)
			// so unrelated models never drown out workspace files.
			if (!explicit && qCompact) {
				const idKey = compactModelSearchText(candidate.id);
				const nameKey = compactModelSearchText(candidate.model.name);
				if (!idKey.includes(qCompact) && !nameKey.includes(qCompact)) continue;
			}
			const tier = classifyModelTier(trimmed, candidate, false);
			if (!explicit && tier >= MATCH_TIER.Weak) continue;
			items.push(buildModelItem(candidate, tier, scope.roles, this.#host.source));
		}

		const bestTier = bestMatchTier(items);
		return {
			category: "models",
			items,
			bestTier,
			total: Math.max(items.length, ranked.length),
			available: true,
		};
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		_onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null> {
		const pending = this.#host.registry.retryUnavailableDiscovery();
		if (!pending) return null;
		await untilAborted(signal, pending);
		if (signal.aborted) return null;
		return this.querySync(q);
	}
}
