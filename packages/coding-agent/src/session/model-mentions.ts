import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { formatModelString } from "../config/model-resolver";
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import {
	MODEL_MENTION_RE,
	MODEL_MENTION_TAG_RE,
	type ModelMention,
	modelMentionDisplayName,
	modelMentionName,
	modelMentionTag,
	resolveModelMentionToken,
} from "./model-mention-syntax";
import { AUTO_THINKING, parseEffort } from "../thinking/levels";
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
		const { agent, selector, name, thinkingLevel } = entry.data;
		if (
			typeof agent !== "string" ||
			!/^m\d+$/.test(agent) ||
			typeof selector !== "string" ||
			typeof name !== "string" ||
			(thinkingLevel !== undefined &&
				(typeof thinkingLevel !== "string" ||
					parseEffort(thinkingLevel) !== thinkingLevel ||
					!selector.endsWith(`:${thinkingLevel}`)))
		)
			continue;
		if (agents.has(agent) || selectors.has(selector)) continue;
		agents.add(agent);
		selectors.add(selector);
		mentions.push({ agent, selector, name, thinkingLevel });
	}
	return mentions;
}

/** A `^` selector resolved within the session picker's model scope. */
export type ResolvedModelMention = Omit<ModelMention, "agent">;

/** Session capabilities needed to authorize and persist model mentions. */
export interface ModelMentionHost {
	sessionManager: SessionManager;
	/** Authenticated models after the session's enabledModels allow-list. */
	availableModels(): readonly Model[];
	scopedModels(): ReadonlyArray<Model>;
	/** Live parent agents, preserving picker scope and availability in nested delegation. */
	inheritedAgents?: () => readonly AgentDefinition[];
}

/** Owns branch-local model pseudonyms and automatic model agents. */
export class ModelMentionRegistry {
	readonly #host: ModelMentionHost;
	#mentions: ModelMention[] = [];
	readonly #bySelector = new Map<string, ModelMention>();
	readonly #agents = new Set<string>();
	readonly #modelAgents = new WeakMap<Model, AgentDefinition>();
	readonly #inheritedMentions: readonly AgentDefinition[];

	constructor(host: ModelMentionHost) {
		this.#host = host;
		// Branch-local aliases must not be rebound by later tags or rewinds in the parent.
		this.#inheritedMentions = host.inheritedAgents?.().filter(agent => !agent.modelAgent) ?? [];
		for (const agent of this.#inheritedMentions) this.#agents.add(agent.name);
	}

	/** Rebuild pseudonyms after resume, rewind, or a session switch. */
	syncFromBranch(): void {
		this.#mentions = readModelMentions(this.#host.sessionManager.getBranch());
		this.#bySelector.clear();
		this.#agents.clear();
		for (const agent of this.#inheritedMentions) this.#agents.add(agent.name);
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
	 * Resolve `provider/id[:level]` within the session picker's model scope. Exact ids win:
	 * some contain colons (`qwen3:8b`) or end in a level name (`glm-4.7:max`). A level
	 * spelling whose canonical selector is another model's id (`:ma` beside a literal
	 * `…:max`) stays unresolved, since dispatch would run that other model.
	 */
	resolve(selector: string): ResolvedModelMention | undefined {
		const scoped = this.#host.scopedModels();
		const available = this.#host.availableModels();
		const models = scoped.length > 0 ? scoped : available;
		const exact = models.find(model => formatModelString(model) === selector);
		if (exact) return { selector, name: modelMentionDisplayName(exact) };
		const colon = selector.lastIndexOf(":");
		if (colon <= 0) return undefined;
		const base = selector.slice(0, colon);
		const model = models.find(candidate => formatModelString(candidate) === base);
		if (!model) return undefined;
		const suffix = selector.slice(colon + 1);
		if (suffix === AUTO_THINKING) return { selector: base, name: modelMentionDisplayName(model) };
		const effort = parseEffort(suffix);
		if (effort === undefined || !getSupportedEfforts(model).includes(effort)) return undefined;
		const canonical = `${base}:${effort}`;
		const isModelId = (candidate: Model) => formatModelString(candidate) === canonical;
		if (models.some(isModelId) || (scoped.length > 0 && available.some(isModelId))) {
			return undefined;
		}
		return {
			selector: canonical,
			name: modelMentionName(modelMentionDisplayName(model), effort),
			thinkingLevel: effort,
		};
	}

	/** Register user-tagged models and replace their tokens with persisted agent tags. */
	expandMentions(text: string): string {
		if (!text.includes("^")) return text;
		return text.replace(MODEL_MENTION_RE, (token, delimiter: string, selector: string) => {
			const match = resolveModelMentionToken(
				selector,
				candidate => this.#bySelector.get(candidate) ?? this.resolve(candidate),
			);
			if (!match) return token;
			let mention = this.#bySelector.get(match.value.selector);
			if (!mention) {
				let next = 1;
				while (this.#agents.has(`m${next}`)) next++;
				mention = { agent: `m${next}`, ...match.value };
				this.#host.sessionManager.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, mention);
				this.#mentions.push(mention);
				this.#bySelector.set(mention.selector, mention);
				this.#agents.add(mention.agent);
			}
			return `${delimiter}${modelMentionTag(mention)}${match.suffix}`;
		});
	}

	/** Expose inherited tags, live parent model agents, local tags, then root model agents. */
	sessionAgents(): AgentDefinition[] {
		const task = getBundledAgent("task");
		if (!task) throw new Error("Bundled task agent is unavailable");
		const inherited = this.#host.inheritedAgents?.();
		const agents: AgentDefinition[] = [...this.#inheritedMentions];
		if (inherited) {
			for (const agent of inherited) {
				if (agent.modelAgent) agents.push(agent);
			}
		}
		const names = new Set(agents.map(agent => agent.name));
		for (const mention of this.#mentions) {
			if (names.has(mention.agent)) continue;
			names.add(mention.agent);
			agents.push({
				...task,
				name: mention.agent,
				description: prompt.render(modelMentionDescription, {
					name: mention.name,
					selector: mention.selector,
					effort: mention.thinkingLevel,
					tagged: true,
				}),
				model: [mention.selector],
				thinkingLevel: mention.thinkingLevel ?? task.thinkingLevel,
				filePath: undefined,
			});
		}
		// Children inherit the live parent pool instead of widening to their unscoped registry.
		if (inherited) return agents;
		const scoped = this.#host.scopedModels();
		const scopedSelectors = scoped.length > 0 ? new Set(scoped.map(formatModelString)) : undefined;
		for (const model of this.#host.availableModels()) {
			if (modelKind(model) !== "chat" || model.supportsTools === false) continue;
			const selector = formatModelString(model);
			if (scopedSelectors && !scopedSelectors.has(selector)) continue;
			let agent = this.#modelAgents.get(model);
			if (!agent) {
				agent = {
					...task,
					name: selector,
					description: prompt.render(modelMentionDescription, {
						name: modelMentionDisplayName(model),
						selector,
						tagged: false,
					}),
					model: [selector],
					filePath: undefined,
					modelAgent: true,
				};
				this.#modelAgents.set(model, agent);
			}
			if (names.has(agent.name)) continue;
			names.add(agent.name);
			agents.push(agent);
		}
		return agents;
	}
}
