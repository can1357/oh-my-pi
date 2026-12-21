import type { Model } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { formatWireXmlTag, modelAgentRefNumber } from "../atoms/wire-reference";
import { type ModelSpeed, parseModelSpeed } from "../config/service-tier";
import { AUTO_THINKING, parseEffort } from "../thinking/levels";

/** Whitespace-delimited token; groups are leading delimiter and selector. Reset lastIndex before reuse. */
export const MODEL_MENTION_RE = /(^|\s)\^([^\s^]+)(?=\s|$)/g;

/** Trailing prose punctuation and closing delimiters a token may carry, e.g. `(use ^a/b)`. */
export const TOKEN_TRAILING_PUNCTUATION = ".,;:!?)]}\"'`";
const CLOSER_OPENERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/**
 * `token` without its trailing `TOKEN_TRAILING_PUNCTUATION`. A closer the token itself opened
 * stays: `git://diff/stash@{0}` and `ssh://[::1]` keep their brackets, `dev]` loses its own.
 */
export function trimTokenPunctuation(token: string): string {
	let end = token.length;
	while (end > 0 && TOKEN_TRAILING_PUNCTUATION.includes(token[end - 1]!)) {
		const opener = CLOSER_OPENERS[token[end - 1]!];
		if (opener) {
			let depth = 0;
			for (let i = 0; i < end; i++) {
				if (token[i] === opener) depth++;
				else if (token[i] === token[end - 1]) depth--;
			}
			if (depth >= 0) break;
		}
		end--;
	}
	return token.slice(0, end);
}
/** Opening delimiters a token may follow directly, e.g. `(^a/b`. */
export const TOKEN_OPENING_DELIMITERS = "([{\"'`<=";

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
	while (end > 0 && TOKEN_TRAILING_PUNCTUATION.includes(token[end - 1]!)) {
		end--;
		const selector = token.slice(0, end);
		const resolved = resolve(selector);
		if (resolved !== undefined) return { value: resolved, suffix: token.slice(end) };
	}
	return undefined;
}

/** Submitted mention; groups are agent pseudonym and display name (accepts `<MDL id="1" …/>` and legacy `<model …/>`). */
export const MODEL_MENTION_TAG_RE = /<(?:MDL|model)(?:\s+id="[1-9]\d*")?\s+agent="(m\d+)"\s+name="([^"]*)"\/>/g;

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

export interface ModelMentionSelectorParts {
	base: string;
	thinkingLevel?: Effort | typeof AUTO_THINKING;
	speed?: ModelSpeed;
}

/**
 * Peel at most one effort and one speed in either order. The whole selector
 * and every intermediate literal model id win over further interpretation.
 * The remainder can be a model search query rather than an exact id.
 */
export function splitModelMentionModifiers(
	selector: string,
	isLiteral: (selector: string) => boolean,
): ModelMentionSelectorParts {
	let base = selector;
	let thinkingLevel: Effort | typeof AUTO_THINKING | undefined;
	let speed: ModelSpeed | undefined;
	for (let round = 0; round < 2; round++) {
		const colon = base.lastIndexOf(":");
		if (colon <= 0) break;
		const modifier = parseModelMentionModifier(base.slice(colon + 1));
		if (!modifier || isLiteral(base)) break;
		if (modifier.kind === "effort") {
			if (thinkingLevel !== undefined) return { base: selector };
			thinkingLevel = modifier.effort ?? AUTO_THINKING;
		} else {
			if (speed !== undefined) return { base: selector };
			speed = modifier.speed;
		}
		base = base.slice(0, colon);
	}
	return { base, thinkingLevel, speed };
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
	const n = modelAgentRefNumber(mention.agent);
	return formatWireXmlTag("MDL", {
		id: n !== undefined ? String(n) : undefined,
		agent: mention.agent,
		name: mention.name,
	});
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
