import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import { MODEL_SPEED_TIERS, parseModelSpeed, supportedModelSpeeds } from "../config/service-tier";
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import { parseEffort } from "../thinking/levels";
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
import type { SessionContextEntryMetadata } from "./session-context";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

/** Journal entry identifying a model the user authorized for delegation. */
export const MODEL_MENTION_ENTRY_TYPE = "model_mention";

/** The `m<N>` agents whose expanded mention tags appear in `text`. */
export function referencedModelAgents(text: string): Set<string> {
	return new Set(Array.from(text.matchAll(MODEL_MENTION_TAG_RE), match => match[1]!));
}

function isModelMentionMetadata(metadata: SessionContextEntryMetadata): boolean {
	return metadata.type === "custom" && metadata.customType === MODEL_MENTION_ENTRY_TYPE;
}

/** Replay valid branch entries, keeping the first occurrence of each agent and selector. */
export function readModelMentions(entries: Iterable<SessionEntry>): ModelMention[] {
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
		this.#mentions = readModelMentions(this.#host.sessionManager.getBranchMatching(isModelMentionMetadata));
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
		const scoped = this.#host.scopedModels();
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		const named = (id: string) => models.find(model => formatModelString(model) === id);
		const exact = named(selector);
		if (exact) return { selector, name: modelMentionDisplayName(exact) };
		// Peel at most one effort and one speed segment, in either order, until the rest names a model.
		const modifiers: ModelMentionModifiers = {};
		let base = selector;
		let peeled: ModelMentionModifier["kind"] | undefined;
		for (let round = 0; round < 2; round++) {
			const colon = base.lastIndexOf(":");
			if (colon <= 0) return undefined;
			const modifier = parseModelMentionModifier(base.slice(colon + 1));
			if (!modifier || modifier.kind === peeled) return undefined;
			peeled = modifier.kind;
			if (modifier.kind === "effort") modifiers.effort = modifier.effort;
			else modifiers.speed = modifier.speed;
			base = base.slice(0, colon);
			const model = named(base);
			if (!model) continue;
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
		return undefined;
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
