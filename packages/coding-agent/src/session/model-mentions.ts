import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import {
	MODEL_MENTION_RE,
	MODEL_MENTION_TAG_RE,
	type ModelMention,
	expandModelMentionTags,
	modelMentionDisplayName,
	modelMentionName,
	modelMentionTag,
	resolveModelMentionToken,
} from "./model-mention-syntax";
import { AUTO_THINKING, parseEffort } from "../thinking/levels";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { type TranscriptEntryLike, textContent, transcriptEntryMessage } from "./transcript/transcript-entry";

/** Legacy journal definition. A definition alone is not evidence that its user prompt survived. */
export const MODEL_MENTION_ENTRY_TYPE = "model_mention";

/** The `m<N>` agents whose expanded mention tags appear in `text`. */
export function referencedModelAgents(text: string): Set<string> {
	return new Set(Array.from(text.matchAll(MODEL_MENTION_TAG_RE), match => match[1]!));
}

export interface ModelMentionInput {
	draft: string;
	mentions: ModelMention[];
}

function isMention(value: unknown): value is ModelMention {
	if (!isRecord(value)) return false;
	const { agent, selector, name, thinkingLevel } = value;
	return (
		typeof agent === "string" &&
		/^m\d+$/.test(agent) &&
		typeof selector === "string" &&
		typeof name === "string" &&
		(thinkingLevel === undefined ||
			(typeof thinkingLevel === "string" &&
				parseEffort(thinkingLevel) === thinkingLevel &&
				selector.endsWith(`:${thinkingLevel}`)))
	);
}

/** Index the user's tokens once. A selector can end at any point in the token's trailing punctuation. */
function draftNames(draft: string): (mention: ModelMention) => boolean {
	const stem = (word: string) => {
		let end = word.length;
		while (end > 0 && ".,;:!?".includes(word[end - 1]!)) end--;
		return word.slice(0, end);
	};
	const tokens = new Map<string, string[]>();
	for (const match of draft.matchAll(MODEL_MENTION_RE)) {
		const word = match[2]!;
		const key = stem(word);
		const group = tokens.get(key);
		if (group) group.push(word);
		else tokens.set(key, [word]);
	}
	for (const group of tokens.values()) if (group.length > 1) group.sort();
	const named = (spelling: string) => {
		const group = tokens.get(stem(spelling));
		if (!group) return false;
		// Only tokens with the same non-punctuation stem can corroborate the spelling.
		let low = 0;
		let high = group.length;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (group[mid]! < spelling) low = mid + 1;
			else high = mid;
		}
		return group[low]?.startsWith(spelling) === true;
	};
	return ({ selector, thinkingLevel }) => {
		if (named(selector)) return true;
		if (!thinkingLevel) return named(`${selector}:auto`);
		const base = selector.slice(0, -thinkingLevel.length);
		for (let end = 2; end < thinkingLevel.length; end++) {
			const prefix = thinkingLevel.slice(0, end);
			if (parseEffort(prefix) === thinkingLevel && named(base + prefix)) return true;
		}
		return false;
	};
}

// Queues publish fresh views over the same immutable messages. Do not rescan a draft on each publication.
const validatedInputs = new WeakMap<AgentMessage, ModelMentionInput | undefined>();

/** Only the user's own input can carry delegation grants; never inspect agent/skill body text for new selectors. */
export function modelMentionInput(message: AgentMessage): ModelMentionInput | undefined {
	// A custom payload can carry arbitrary details. Only a user-invoked skill's raw arguments
	// can corroborate its receipt, even when SKILL.md itself contains model tags.
	if (message.role !== "user" && message.role !== "custom") return undefined;
	if (message.attribution === "agent") return undefined;
	const owner =
		message.role === "user"
			? !message.synthetic && message
			: message.attribution === "user" &&
				message.customType === "skill-prompt" &&
				isRecord(message.details) &&
				message.details;
	if (!owner || !("modelMentionInput" in owner) || !isRecord(owner.modelMentionInput)) return undefined;
	if (validatedInputs.has(message)) return validatedInputs.get(message);
	const input = validateReceipt(
		message.content,
		owner.modelMentionInput,
		message.role === "custom" ? owner : undefined,
	);
	validatedInputs.set(message, input);
	return input;
}

function validateReceipt(
	content: Extract<AgentMessage, { role: "user" | "custom" }>["content"],
	receipt: Record<string, unknown>,
	skillDetails: object | undefined,
): ModelMentionInput | undefined {
	const { draft, mentions } = receipt;
	if (typeof draft !== "string" || !Array.isArray(mentions) || !mentions.every(isMention)) return undefined;
	if (skillDetails && (!("args" in skillDetails) || skillDetails.args !== draft)) return undefined;
	if (mentions.length > 0) {
		const tags = new Set<string>();
		for (const match of textContent(content).matchAll(MODEL_MENTION_TAG_RE)) tags.add(match[0]);
		const named = draftNames(draft);
		if (!mentions.every(mention => tags.has(modelMentionTag(mention)) && named(mention))) return undefined;
	}
	return { draft, mentions };
}

/** Replay valid branch entries, keeping the first occurrence of each agent and selector. */
export function readModelMentions(entries: readonly SessionEntry[]): ModelMention[] {
	const mentions: ModelMention[] = [];
	const agents = new Set<string>();
	const selectors = new Set<string>();
	let legacy: Map<string, { mention: ModelMention; epoch: number }> | undefined;
	const retain = (mention: ModelMention) => {
		if (agents.has(mention.agent) || selectors.has(mention.selector)) return;
		agents.add(mention.agent);
		selectors.add(mention.selector);
		mentions.push(mention);
	};
	const boundary = entries.findLastIndex(entry => entry.type === "reset_boundary");
	let epoch = -1;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.type === "reset_boundary") {
			epoch = i;
			continue;
		}
		if (entry.type === "custom" && entry.customType === MODEL_MENTION_ENTRY_TYPE && isMention(entry.data)) {
			legacy ??= new Map();
			if (legacy.get(entry.data.agent)?.epoch !== epoch)
				legacy.set(entry.data.agent, { mention: entry.data, epoch });
			continue;
		}
		// Old definitions are a lookup table, never a grant from a pre-clear message.
		if (i < boundary) continue;
		if (entry.type !== "message" && entry.type !== "custom_message") continue;
		if (entry.type === "custom_message" && (entry.customType !== "skill-prompt" || entry.attribution !== "user"))
			continue;
		const message = transcriptEntryMessage(entry);
		if (!message) continue;
		const input = modelMentionInput(message);
		if (input) {
			for (const mention of input.mentions) retain(mention);
		} else if (
			legacy &&
			((message.role === "user" && !message.synthetic && message.attribution !== "agent") ||
				(message.role === "custom" && message.customType === "skill-prompt" && message.attribution === "user"))
		) {
			const text = textContent(message.content);
			const named =
				message.role === "custom" && isRecord(message.details) && typeof message.details.args === "string"
					? draftNames(message.details.args)
					: undefined;
			for (const tag of text.matchAll(MODEL_MENTION_TAG_RE)) {
				const mention = legacy.get(tag[1]!)?.mention;
				if (!mention || tag[0] !== modelMentionTag(mention)) continue;
				if (message.role === "custom" && !named?.(mention)) continue;
				retain(mention);
			}
		}
	}
	return mentions;
}

/** New prompts store the exact submitted draft; recover legacy tags from this entry's own branch. */
export function restoreModelMentionDraft(session: SessionManager, entry: TranscriptEntryLike, draft: string): string {
	if (
		entry.type !== "message" ||
		entry.message.role !== "user" ||
		entry.message.synthetic ||
		entry.message.attribution === "agent" ||
		!draft.includes('<model agent="')
	)
		return draft;
	const input = modelMentionInput(entry.message);
	if (input) return input.draft;
	const selectors = new Map<string, string>();
	for (const mention of readModelMentions(session.getBranch(entry.id))) selectors.set(mention.agent, mention.selector);
	return expandModelMentionTags(draft, agent => selectors.get(agent));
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
	#bySelector = new Map<string, ModelMention>();
	readonly #agents = new Set<string>();

	constructor(host: ModelMentionHost) {
		this.#host = host;
		this.#inheritedAgents = host.inheritedAgents ?? [];
	}

	/** Keep this branch's reservations if its undelivered prompts will also be restored. */
	get reservations(): Iterable<ModelMention> {
		return this.#bySelector.values();
	}

	/** Rebuild pseudonyms after resume, rewind, or a session switch. */
	syncFromBranch(reservations?: Iterable<ModelMention>): void {
		this.#mentions = readModelMentions(this.#host.sessionManager.getBranch());
		this.#bySelector = new Map();
		this.#agents.clear();
		for (const agent of this.#inheritedAgents) {
			this.#agents.add(agent.name);
		}
		for (const source of [reservations ?? [], this.#mentions]) {
			for (const mention of source) {
				this.#bySelector.set(mention.selector, mention);
				this.#agents.add(mention.agent);
			}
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
		const models = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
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
		if (models.some(isModelId) || (scoped.length > 0 && this.#host.modelRegistry.getAvailable().some(isModelId))) {
			return undefined;
		}
		return {
			selector: canonical,
			name: modelMentionName(modelMentionDisplayName(model), effort),
			thinkingLevel: effort,
		};
	}

	/** Reserve stable names for rendering; they are not available to tasks until their owner is recorded. */
	expandMentions(text: string, draft = text): { text: string; modelMentionInput?: ModelMentionInput } {
		if (!draft.includes("^") && !text.includes('<model agent="')) return { text };
		const mentions: ModelMention[] = [];
		const resolveToken = (token: string) =>
			resolveModelMentionToken(token, candidate => this.#bySelector.get(candidate) ?? this.resolve(candidate));
		const allowed =
			draft === text
				? undefined
				: new Set(Array.from(draft.matchAll(MODEL_MENTION_RE), match => resolveToken(match[2]!)?.value.selector));
		const expanded = text.replace(MODEL_MENTION_RE, (token, delimiter: string, selector: string) => {
			const match = resolveToken(selector);
			if (!match || (allowed && !allowed.has(match.value.selector))) return token;
			let mention = this.#bySelector.get(match.value.selector);
			if (!mention) {
				let next = 1;
				while (this.#agents.has(`m${next}`)) next++;
				mention = { agent: `m${next}`, ...match.value };
				this.#bySelector.set(mention.selector, mention);
				this.#agents.add(mention.agent);
			}
			if (!mentions.includes(mention)) mentions.push(mention);
			return `${delimiter}${modelMentionTag(mention)}${match.suffix}`;
		});
		return mentions.length || expanded.includes('<model agent="')
			? { text: expanded, modelMentionInput: { draft, mentions } }
			: { text: expanded };
	}

	/** Called only for a recorded user input, never when a queue item or a skill preview is constructed. */
	record(message: AgentMessage): void {
		const input = modelMentionInput(message);
		if (!input) return;
		for (const mention of input.mentions) {
			const reserved = this.#bySelector.get(mention.selector);
			if (reserved?.agent !== mention.agent) continue;
			if (!this.#mentions.some(known => known.agent === mention.agent)) this.#mentions.push(reserved);
		}
	}

	/** Expose inherited and session-tagged models as general-purpose task agents. */
	sessionAgents(anticipated?: readonly ModelMention[]): AgentDefinition[] {
		const task = getBundledAgent("task");
		if (!task) throw new Error("Bundled task agent is unavailable");
		const inheritedNames = new Set(this.#inheritedAgents.map(agent => agent.name));
		const mentions = anticipated?.length ? [...this.#mentions] : this.#mentions;
		if (anticipated) {
			for (const mention of anticipated) {
				if (!mentions.some(known => known.agent === mention.agent)) mentions.push(mention);
			}
		}
		return [
			...this.#inheritedAgents,
			...mentions
				.filter(mention => !inheritedNames.has(mention.agent))
				.map(mention => ({
					...task,
					name: mention.agent,
					description: prompt.render(modelMentionDescription, {
						name: mention.name,
						selector: mention.selector,
						effort: mention.thinkingLevel,
					}),
					model: [mention.selector],
					thinkingLevel: mention.thinkingLevel ?? task.thinkingLevel,
					filePath: undefined,
				})),
		];
	}
}
