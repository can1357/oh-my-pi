import type { Model } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { realizesAgentServiceTier, type ServiceTierInheritSettingValue } from "../config/service-tier";
import { AUTO_THINKING, parseEffort } from "../thinking/levels";

/** Whitespace-delimited token; groups are leading delimiter and selector. Reset lastIndex before reuse. */
export const MODEL_MENTION_RE = /(^|\s)\^([^\s^]+)(?=\s|$)/g;

/**
 * Resolve a whitespace-delimited mention while preserving prose punctuation.
 * Full selectors win, including ids that themselves end in punctuation.
 */
export function resolveModelMentionToken<T>(
	token: string,
	resolve: (selector: string) => T | undefined,
	isKnown?: (selector: string) => boolean,
): { value: T; suffix: string } | undefined {
	const value = resolve(token);
	if (value !== undefined) return { value, suffix: "" };
	// A known exact selector whose chip label is taken must stay literal;
	// stripping punctuation here would collapse a different model's chip.
	if (isKnown?.(token)) return undefined;
	let end = token.length;
	while (end > 0 && ".,;:!?".includes(token[end - 1]!)) {
		end--;
		const selector = token.slice(0, end);
		const resolved = resolve(selector);
		if (resolved !== undefined) return { value: resolved, suffix: token.slice(end) };
	}
	return undefined;
}

/** Submitted mention; groups are agent pseudonym and display name. */
export const MODEL_MENTION_TAG_RE = /<model agent="(m\d+)" name="([^"]*)"\/>/g;

const MODEL_SPEEDS = ["fast", "ultrafast", "slow", "std"] as const;

/** A `:<speed>` suffix on a mention (`^opus:fast`): the service tier its subagent runs on. */
export type ModelSpeed = (typeof MODEL_SPEEDS)[number];

/** Service-tier setting each speed gives the mention's subagent; `std` drops inherited tiers. */
export const MODEL_SPEED_TIERS: Readonly<Record<ModelSpeed, ServiceTierInheritSettingValue>> = {
	fast: "priority",
	ultrafast: "ultrafast",
	slow: "flex",
	std: "none",
};

/** Parse a `:<speed>` segment, accepting unambiguous abbreviations of two or more characters like efforts do. */
export function parseModelSpeed(value: string): ModelSpeed | undefined {
	const exact = MODEL_SPEEDS.find(speed => speed === value);
	if (exact || value.length < 2) return exact;
	const matches = MODEL_SPEEDS.filter(speed => speed.startsWith(value));
	return matches.length === 1 ? matches[0] : undefined;
}

/** Speeds a subagent on `model` realizes, in suffix-completion order. */
export function supportedModelSpeeds(model: Model): ModelSpeed[] {
	return MODEL_SPEEDS.filter(speed => realizesAgentServiceTier(MODEL_SPEED_TIERS[speed], model));
}

/** Effort and speed a mention tags onto its model. */
export interface ModelMentionModifiers {
	effort?: Effort;
	speed?: ModelSpeed;
}

/** One `:<segment>` of a mention selector: an effort (`auto` leaves it unset) or a speed. */
export type ModelMentionModifier = { kind: "effort"; effort?: Effort } | { kind: "speed"; speed: ModelSpeed };

/** The effort or speed a selector segment names; the two vocabularies never share a spelling. */
export function parseModelMentionModifier(segment: string): ModelMentionModifier | undefined {
	if (segment === AUTO_THINKING) return { kind: "effort" };
	const effort = parseEffort(segment);
	if (effort) return { kind: "effort", effort };
	const speed = parseModelSpeed(segment);
	return speed ? { kind: "speed", speed } : undefined;
}

/** Append modifiers in canonical order: `provider/id[:<effort>][:<speed>]`. */
export function withMentionModifiers(selector: string, { effort, speed }: ModelMentionModifiers): string {
	let out = selector;
	if (effort) out += `:${effort}`;
	if (speed) out += `:${speed}`;
	return out;
}

/** A user-tagged model usable as a subagent pseudonym on the current session branch. */
export interface ModelMention {
	agent: string;
	/** Canonical selector: `provider/id`, then `:<effort>` and `:<speed>` when the tag names them. */
	selector: string;
	name: string;
	/** Initial effort from the tag's `:<level>` suffix; absent keeps the agent's default policy. */
	thinkingLevel?: Effort;
	/** Speed from the tag's `:<speed>` suffix; absent keeps the subagent service-tier settings. */
	speed?: ModelSpeed;
}

/** Model selector a mention's subagent resolves: the canonical selector without `:<speed>`, which sets its tier instead. */
export function mentionDispatchSelector({ selector, speed }: Pick<ModelMention, "selector" | "speed">): string {
	return speed ? selector.slice(0, -speed.length - 1) : selector;
}

/** Expand a composer atom back into its canonical model selector. */
export function modelMentionToken(selector: string): string {
	return `^${selector}`;
}

/** Selector named by a `^` mention token; any other text is returned unchanged. */
export function modelMentionSelector(token: string): string {
	return token.startsWith("^") ? token.slice(1) : token;
}

/** Encode a registered mention for the user message sent to the model. */
export function modelMentionTag(mention: ModelMention): string {
	return `<model agent="${mention.agent}" name="${mention.name}"/>`;
}

/** Use the catalog display name, without quotes, or the id when the name is empty. */
export function modelMentionDisplayName(model: Model): string {
	return (model.name.trim() || model.id).replaceAll('"', "");
}

/** Display name of a mention, naming the tagged effort and speed so tags of one model stay distinct. */
export function modelMentionName(displayName: string, { effort, speed }: ModelMentionModifiers): string {
	let name = displayName;
	if (effort) name += ` · ${effort}`;
	if (speed) name += ` · ${speed}`;
	return name;
}

/** Restore known submitted tags to editable selectors; leave unknown agents literal. */
export function expandModelMentionTags(text: string, selectorFor: (agent: string) => string | undefined): string {
	return text.replace(MODEL_MENTION_TAG_RE, (tag, agent: string) => {
		const selector = selectorFor(agent);
		return selector === undefined ? tag : modelMentionToken(selector);
	});
}
