import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { bindConfiguredLeaf, formatModelString, resolveRoleChainLeaves } from "../config/model-resolver";
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { MODEL_SPEED_TIERS, parseModelSpeed, supportedModelSpeeds } from "../config/service-tier";
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import { AUTO_THINKING, parseEffort } from "../thinking/levels";
import {
	MODEL_MENTION_TAG_RE,
	mentionDispatchSelector,
	type ModelMention,
	type ModelMentionModifier,
	type ModelMentionModifiers,
	modelMentionDisplayName,
	modelMentionName,
	parseModelMentionModifier,
	withMentionModifiers,
} from "./model-mention-syntax";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

/** Journal entry identifying a model the user authorized for delegation. */
export const MODEL_MENTION_ENTRY_TYPE = "model_mention";

/** The `m<N>` agents whose expanded mention tags appear in `text`. */
export function referencedModelAgents(text: string): Set<string> {
	return new Set(Array.from(text.matchAll(MODEL_MENTION_TAG_RE), match => match[1]!));
}

/** Replay valid branch entries, keeping the first occurrence of each agent and selector. */
export function readModelMentions(entries: readonly SessionEntry[]): ModelMention[] {
	const mentions: ModelMention[] = [];
	const agents = new Set<string>();
	const selectors = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== MODEL_MENTION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const { agent, selector, name, thinkingLevel, speed } = entry.data;
		// Modifiers must be canonical spellings that the selector ends with.
		const effort = typeof thinkingLevel === "string" ? parseEffort(thinkingLevel) : undefined;
		const tier = typeof speed === "string" ? parseModelSpeed(speed) : undefined;
		if (
			typeof agent !== "string" ||
			!/^m\d+$/.test(agent) ||
			typeof selector !== "string" ||
			typeof name !== "string" ||
			effort !== thinkingLevel ||
			tier !== speed ||
			!selector.endsWith(withMentionModifiers("", { effort, speed: tier }))
		)
			continue;
		if (agents.has(agent) || selectors.has(selector)) continue;
		agents.add(agent);
		selectors.add(selector);
		mentions.push({ agent, selector, name, thinkingLevel: effort, speed: tier });
	}
	return mentions;
}

/** A `^` selector resolved within the session picker's model scope. */
export type ResolvedModelMention = Omit<ModelMention, "agent">;

/** Session capabilities needed to authorize and persist model mentions. */
export interface ModelMentionHost {
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	scopedModels(): ReadonlyArray<Model>;
	/** Role assignments (`modelRoles`) for resolving `@role` mention selectors. */
	roleLookup?: ModelRoleLookup;
	/** User-authorized model agents inherited from the parent session. */
	inheritedAgents?: readonly AgentDefinition[];
}

/** Owns branch-local pseudonyms for models explicitly tagged by the user. */
export class ModelMentionRegistry {
	readonly #host: ModelMentionHost;
	readonly #inheritedAgents: readonly AgentDefinition[];
	#mentions: ModelMention[] = [];
	readonly #bySelector = new Map<string, ModelMention>();
	readonly #agents = new Set<string>();

	constructor(host: ModelMentionHost) {
		this.#host = host;
		this.#inheritedAgents = host.inheritedAgents ?? [];
	}

	/** Rebuild pseudonyms after resume, rewind, or a session switch. */
	syncFromBranch(): void {
		this.#mentions = readModelMentions(this.#host.sessionManager.getBranch());
		this.#bySelector.clear();
		this.#agents.clear();
		for (const agent of this.#inheritedAgents) {
			this.#agents.add(agent.name);
		}
		for (const mention of this.#mentions) {
			this.#bySelector.set(mention.selector, mention);
			this.#agents.add(mention.agent);
		}
	}

	/** User-authorized model pseudonyms in first-mention order. */
	get mentions(): readonly ModelMention[] {
		return this.#mentions;
	}

	/**
	 * Resolve `provider/id[:level][:speed]` (modifiers in either order) within the session picker's
	 * model scope. Exact ids win: some contain colons (`qwen3:8b`) or end in a level name
	 * (`glm-4.7:max`). Levels and speeds the model cannot run stay unresolved.
	 */
	resolve(selector: string): ResolvedModelMention | undefined {
		if (!selector.startsWith("@")) return this.#resolveConcrete(selector);
		return this.#expandRoleMention(selector) ?? this.#resolveConcrete(selector);
	}

	/**
	 * Resolve a `@role[:effort][:speed]` mention: the role's configured patterns in order, first
	 * resolvable wins (mirroring first-available selection elsewhere). Bare mentions inherit the
	 * role configuration's own effort/speed suffixes; mention-typed modifiers override per kind.
	 * Returns `undefined` for unknown roles and for roles whose patterns all fail to resolve —
	 * including values carrying `@upstream` pins, which no scoped id matches, so the pin is
	 * refused rather than silently dropped.
	 */
	#expandRoleMention(selector: string): ResolvedModelMention | undefined {
		const lookup = this.#host.roleLookup;
		if (!lookup) return undefined;
		// Peel mention-typed modifiers; they override the role configuration's own per kind.
		// Presence is tracked separately from the value: `:auto`/`:inherit` parse to an
		// effort kind with an undefined payload but must still override the role's configured
		// effort (back to the model's automatic thinking).
		const modifiers: ModelMentionModifiers = {};
		const typed = { effort: false, speed: false };
		let base = selector;
		let peeled: ModelMentionModifier["kind"] | undefined;
		for (let round = 0; round < 2; round++) {
			const colon = base.lastIndexOf(":");
			if (colon <= 1) break;
			const modifier = parseModelMentionModifier(base.slice(colon + 1));
			if (!modifier || modifier.kind === peeled) break;
			peeled = modifier.kind;
			if (modifier.kind === "effort") {
				modifiers.effort = modifier.effort;
				typed.effort = true;
			} else {
				modifiers.speed = modifier.speed;
				typed.speed = true;
			}
			base = base.slice(0, colon);
		}
		if (!base.startsWith("@") || base.length <= 1) return undefined;
		// Resolve the chain through the structured walker: hop effort suffixes stay
		// MODIFIERS on each leaf, because flattened onto leaf text (`worker: "@swe:max"`
		// over `swe: "d/r"` → `d/r:max`) they are indistinguishable from a literal id tail
		// and would bind that literal model, bypassing the collision check a direct `^`
		// mention applies. Per-leaf provenance keeps an unused fallback branch's hop
		// suffix from leaking into the winning leaf. Outermost hop suffixes win per path,
		// mirroring the role system's explicit-suffix-wins rule.
		const leaves = resolveRoleChainLeaves(base, lookup);
		if (!leaves) return undefined;
		for (const leaf of leaves) {
			// Leaf values are user-written concrete selectors in the configured-selector
			// grammar (`d/r:xhigh`, `d/r:off`), parsed model-aware so literal ids ending in
			// level spellings (`d/r:max`) still win. Mention-modifier parsing alone would
			// fail to bind `d/r:off` and skip to a later fallback model — switching models
			// the user never configured.
			const configured = this.#parseConfiguredLeaf(leaf.pattern);
			if (!configured) continue;
			// Effort cascade: typed mention suffix > outermost hop > leaf-configured.
			// Concrete levels map into the mention vocabulary directly; `:auto` and
			// `:inherit` mean no explicit effort (a hop `:auto` still counts as a decision,
			// clearing what the leaf configured); `:off` has no mention representation —
			// when the layer that wins the cascade is `off`, the mention stays literal
			// rather than silently enabling reasoning the configuration disabled.
			let effort: Effort | undefined;
			const speed = typed.speed ? modifiers.speed : configured.modifiers.speed;
			if (typed.effort) {
				effort = modifiers.effort;
			} else {
				const hop = leaf.hopLevels.at(-1);
				const winner = hop ?? configured.configuredLevel;
				if (winner !== undefined && winner !== AUTO_THINKING && winner !== ThinkingLevel.Inherit) {
					const parsed = parseEffort(winner);
					if (!parsed) return undefined;
					effort = parsed;
				}
			}
			// First-available semantics apply to the BASE model only: this pattern's model exists,
			// so it wins and every modifier question is settled on it. Validating the final
			// modifiers per pattern would let a typed override (`^@swe:high`) skip to a later
			// model just because the first cannot run the level — the tag must stay literal then,
			// never switch models.
			// Validation applies to the final form, never the configured one: a stale configured
			// effort must not block an explicitly typed valid one, and a final effort the model
			// cannot run fails the mention as a whole (no fallback to later patterns).
			return this.#validateConcrete(configured.base, { effort, speed });
		}
		return undefined;
	}

	/**
	 * Parse `provider/id[:effort][:speed]` into base model and modifiers without validating that
	 * the model supports them. Model-aware throughout: exact ids win, and each peeled remainder
	 * is looked up as a literal id before another segment comes off. With `tolerateDuplicates`,
	 * same-kind segments after the first are discarded (rightmost wins, since peeling proceeds
	 * right-to-left) up to four segments; strict mode rejects them after the second segment.
	 */
	#parseConcrete(
		selector: string,
		tolerateDuplicates = false,
	): { base: string; model: Model; modifiers: ModelMentionModifiers } | undefined {
		const scoped = this.#host.scopedModels();
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		const named = (id: string) => models.find(model => formatModelString(model) === id);
		const exact = named(selector);
		if (exact) return { base: selector, model: exact, modifiers: {} };
		const modifiers: ModelMentionModifiers = {};
		const seen = new Set<ModelMentionModifier["kind"]>();
		let base = selector;
		const maxRounds = tolerateDuplicates ? 4 : 2;
		for (let round = 0; round < maxRounds; round++) {
			const colon = base.lastIndexOf(":");
			if (colon <= 0) return undefined;
			const modifier = parseModelMentionModifier(base.slice(colon + 1));
			if (!modifier) return undefined;
			const duplicate = seen.has(modifier.kind);
			if (duplicate && !tolerateDuplicates) return undefined;
			base = base.slice(0, colon);
			if (!duplicate) {
				seen.add(modifier.kind);
				if (modifier.kind === "effort") modifiers.effort = modifier.effort;
				else modifiers.speed = modifier.speed;
			}
			const model = named(base);
			if (model) return { base, model, modifiers };
		}
		return undefined;
	}

	/**
	 * Parse a role-configured leaf pattern through the shared configured-leaf binder,
	 * mapping the binding onto mention modifiers. `configuredLevel` keeps the raw
	 * configured thinking vocabulary (`off`, `inherit`, `:auto`) because the mention
	 * `Effort` type cannot represent all of them.
	 */
	#parseConfiguredLeaf(
		pattern: string,
	): { base: string; model: Model; modifiers: ModelMentionModifiers; configuredLevel?: string } | undefined {
		const scoped = this.#host.scopedModels();
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		const binding = bindConfiguredLeaf(pattern, id => models.find(model => formatModelString(model) === id));
		if (!binding) return undefined;
		const modifiers: ModelMentionModifiers = {};
		if (binding.effort) modifiers.effort = binding.effort;
		if (binding.speed) modifiers.speed = binding.speed;
		return { base: binding.base, model: binding.target, modifiers, configuredLevel: binding.configuredLevel };
	}

	/** Validate a parsed base+modifiers against what the model can actually run. */
	#validateConcrete(base: string, modifiers: ModelMentionModifiers): ResolvedModelMention | undefined {
		const scoped = this.#host.scopedModels();
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		const model = models.find(candidate => formatModelString(candidate) === base);
		if (!model) return undefined;
		const { effort, speed } = modifiers;
		if (effort && !getSupportedEfforts(model).includes(effort)) return undefined;
		if (speed && !supportedModelSpeeds(model).includes(speed)) return undefined;
		// A spelling whose canonical or dispatched selector is another model's id (`:ma` beside a
		// literal `…:max`) stays unresolved: the tag would name or run that other model.
		const canonical = withMentionModifiers(base, modifiers);
		const dispatch = withMentionModifiers(base, { effort });
		const isOtherModel = (id: string) =>
			id !== base &&
			(models.some(candidate => formatModelString(candidate) === id) ||
				(scoped.length > 0 &&
					this.#host.modelRegistry.getAvailable().some(candidate => formatModelString(candidate) === id)));
		if (isOtherModel(canonical) || isOtherModel(dispatch)) return undefined;
		return {
			selector: canonical,
			name: modelMentionName(modelMentionDisplayName(model), modifiers),
			...(effort ? { thinkingLevel: effort } : {}),
			...(speed ? { speed } : {}),
		};
	}

	#resolveConcrete(selector: string): ResolvedModelMention | undefined {
		const parsed = this.#parseConcrete(selector);
		if (!parsed) return undefined;
		if (parsed.base === selector) {
			// Exact literal id, no modifiers to validate.
			return { selector, name: modelMentionDisplayName(parsed.model) };
		}
		return this.#validateConcrete(parsed.base, parsed.modifiers);
	}

	/** Authorize a model selector explicitly introduced by the user. */
	register(selector: string): ModelMention | undefined {
		const match = this.#bySelector.get(selector) ?? this.resolve(selector);
		return match && this.#registerResolved(match);
	}

	#registerResolved(match: ResolvedModelMention): ModelMention {
		const existing = this.#bySelector.get(match.selector);
		if (existing) return existing;
		let next = 1;
		while (this.#agents.has(`m${next}`)) next++;
		const mention = { agent: `m${next}`, ...match };
		this.#host.sessionManager.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, mention);
		this.#mentions.push(mention);
		this.#bySelector.set(mention.selector, mention);
		this.#agents.add(mention.agent);
		return mention;
	}

	/** Expose inherited and session-tagged models as general-purpose task agents. */
	sessionAgents(): AgentDefinition[] {
		const task = getBundledAgent("task");
		if (!task) throw new Error("Bundled task agent is unavailable");
		const inheritedNames = new Set(this.#inheritedAgents.map(agent => agent.name));
		return [
			...this.#inheritedAgents,
			...this.#mentions
				.filter(mention => !inheritedNames.has(mention.agent))
				.map(mention => ({
					...task,
					name: mention.agent,
					description: prompt.render(modelMentionDescription, {
						name: mention.name,
						selector: mention.selector,
						effort: mention.thinkingLevel,
						speed: mention.speed,
					}),
					model: [mentionDispatchSelector(mention)],
					thinkingLevel: mention.thinkingLevel ?? task.thinkingLevel,
					serviceTier: mention.speed && MODEL_SPEED_TIERS[mention.speed],
					filePath: undefined,
				})),
		];
	}
}
