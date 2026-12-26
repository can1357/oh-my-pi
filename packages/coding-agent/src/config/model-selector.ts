import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata, parseThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { type ModelSpeed, parseModelSpeed } from "./service-tier";

/** Opt-in selectors that can otherwise be literal model-id suffixes. */
export interface ThinkingSuffixOptions {
	allowMaxSuffix?: boolean;
	allowAutoAlias?: boolean;
}

/** Selector parsing options with authoritative literal-model lookup. */
export interface ModelStringParseOptions extends ThinkingSuffixOptions {
	isLiteralModelId?: (provider: string, id: string) => boolean;
}

// Suffix recognition for the model-pattern parser: `:max` is a real thinking
// level and `:auto` maps to the auto sentinel. Both are gated behind flags
// (and the literal-id / exact-match guards on the callers) because real model
// ids end in `:max` (e.g. `glm-4.7:max`) — an ungated split would silently
// reinterpret them as a thinking suffix.
/** Recognize all configured effort selectors after literal-id matching. */
export const MAX_THINKING_SUFFIX_OPTIONS: ThinkingSuffixOptions = { allowMaxSuffix: true, allowAutoAlias: true };

/** Parse a suffix while preserving selectors not explicitly enabled. */
export function parseThinkingSuffix(
	value: string,
	options?: ThinkingSuffixOptions,
): ConfiguredThinkingLevel | undefined {
	const level = parseThinkingLevel(value);
	if (level === ThinkingLevel.Max) return options?.allowMaxSuffix === true ? level : undefined;
	if (level !== undefined) return level;
	if (options?.allowAutoAlias === true && value === AUTO_THINKING) return AUTO_THINKING;
	return undefined;
}

/**
 * Split a trailing `:<level>` thinking selector off a model pattern.
 *
 * `level` is set when the suffix parses as a concrete thinking level (or, when
 * the caller opts in via `allowMaxSuffix`/`allowAutoAlias`, the guarded `:max`
 * level / `:auto` sentinel); `base` then has the suffix stripped. Otherwise
 * `base` is the input.
 * `minColonIndex` requires the colon to appear strictly after that index —
 * role-alias callers pass the matched alias prefix length.
 */
export function splitThinkingSuffix(
	pattern: string,
	minColonIndex = -1,
	options?: ThinkingSuffixOptions,
): { base: string; level?: ConfiguredThinkingLevel } {
	const colonIdx = pattern.lastIndexOf(":");
	if (colonIdx <= minColonIndex) return { base: pattern };
	const level = parseThinkingSuffix(pattern.slice(colonIdx + 1), options);
	return level ? { base: pattern.slice(0, colonIdx), level } : { base: pattern };
}

/**
 * Split a `:<speed>` suffix off a model pattern, last or right before a thinking suffix:
 * `opus:fast`, `opus:high:fast` and `opus:fast:high` all yield speed `fast` (the last two
 * base `opus:high`). Without one, `base` is the input. Callers check literal ids first.
 */
export function splitSpeedSuffix(pattern: string): { base: string; speed?: ModelSpeed } {
	const last = pattern.lastIndexOf(":");
	if (last <= 0) return { base: pattern };
	const tail = pattern.slice(last + 1);
	const speed = parseModelSpeed(tail);
	if (speed) return { base: pattern.slice(0, last), speed };
	const previous = pattern.lastIndexOf(":", last - 1);
	if (previous <= 0 || !parseThinkingSuffix(tail, MAX_THINKING_SUFFIX_OPTIONS)) return { base: pattern };
	const inner = parseModelSpeed(pattern.slice(previous + 1, last));
	return inner ? { base: `${pattern.slice(0, previous)}:${tail}`, speed: inner } : { base: pattern };
}

/**
 * Parse a model string in "provider/modelId" format.
 * Returns undefined if the format is invalid.
 */
export function parseModelString(
	modelStr: string,
	options?: ModelStringParseOptions,
): { provider: string; id: string; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const slashIdx = modelStr.indexOf("/");
	if (slashIdx <= 0) return undefined;
	const id = modelStr.slice(slashIdx + 1);
	const provider = modelStr.slice(0, slashIdx);
	// Strip strict thinking level suffixes first (e.g. "claude-sonnet-4-6:high" -> id "claude-sonnet-4-6", thinkingLevel "high").
	const strict = splitThinkingSuffix(id);
	if (strict.level) return { provider, id: strict.base, thinkingLevel: strict.level };
	// `max` is a real thinking level, but real model IDs can also end in
	// `:max`. Context-aware callers pass a literal lookup so those models win.
	const maxAlias = splitThinkingSuffix(id, -1, options);
	if (maxAlias.level) {
		return options?.isLiteralModelId?.(provider, id) === true
			? { provider, id }
			: { provider, id: maxAlias.base, thinkingLevel: maxAlias.level };
	}
	return { provider, id };
}

export function formatModelSelectorValue(selector: string, thinkingLevel: ConfiguredThinkingLevel | undefined): string {
	return thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit ? `${selector}:${thinkingLevel}` : selector;
}

/**
 * {@link formatModelSelectorValue} as people read it: `openai/gpt-5.5 · high`. An unset or `inherit`
 * effort shows the model alone.
 */
export function formatModelSelectorLabel(selector: string, thinkingLevel: ConfiguredThinkingLevel | undefined): string {
	return thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit
		? `${selector} · ${getConfiguredThinkingLevelMetadata(thinkingLevel).label}`
		: selector;
}

/** Bare slug (`cerebras`) or tiered/regional slug (`google-ai-studio/priority`, `google-vertex/global/flex`). */
const UPSTREAM_ROUTING_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

/**
 * Split a trailing `@<upstream>` provider-routing selector off a model pattern.
 *
 * `openrouter/z-ai/glm-4.7@cerebras` -> base `openrouter/z-ai/glm-4.7`, upstream
 * `cerebras`. Tiered upstreams keep their path (`...@google-ai-studio/priority`).
 * A `:thinking` suffix after the slug is kept on the base
 * (`...@cerebras:high` -> base `...:high`). Returns undefined when there is no
 * `@` or the suffix is not a bare provider slug, so model ids that legitimately
 * contain `@` (`claude-opus-4-8@default`, `workers-ai/@cf/...`) are never split.
 */
export function splitUpstreamRouting(pattern: string): { base: string; upstream: string } | undefined {
	const at = pattern.lastIndexOf("@");
	if (at <= 0) return undefined;
	const rest = pattern.slice(at + 1);
	const colon = rest.indexOf(":");
	const upstream = colon === -1 ? rest : rest.slice(0, colon);
	if (!UPSTREAM_ROUTING_SLUG.test(upstream)) return undefined;
	const trailing = colon === -1 ? "" : rest.slice(colon);
	return { base: pattern.slice(0, at) + trailing, upstream };
}

/**
 * `isLiteralModelId` over a registry lookup that also resolves aliases. An id ending in an effort word
 * (`router:high`) is literal only when the model found carries that suffix in its own id; a per-effort
 * alias resolves to a model without it, so its suffix stays an effort.
 */
export function literalModelIdLookup(
	find: (provider: string, id: string) => { id: string } | undefined,
): (provider: string, id: string) => boolean {
	return (provider, id) => {
		const found = find(provider, id);
		if (!found) return false;
		const { level } = splitThinkingSuffix(id, -1, MAX_THINKING_SUFFIX_OPTIONS);
		return !level || splitThinkingSuffix(found.id, -1, MAX_THINKING_SUFFIX_OPTIONS).level === level;
	};
}

/** A selector's model, explicit effort and `@upstream` routing, as {@link parseRoutedModelString} reads them. */
export interface RoutedModelString {
	provider: string;
	id: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** The `@<slug>` routing split off the id; undefined for a literal or unrouted id. */
	upstream: string | undefined;
}

/**
 * Parse a model selector with its effort and `@upstream` routing. A proven literal id
 * (`options.isLiteralModelId`) wins over routing, so `google-vertex/claude-opus-4-8@default` stays one id
 * when the catalog has it; otherwise a trailing `@<slug>` is split off before the effort, in either
 * authored order (`…@cerebras:high`, `…:high@cerebras`). It wins over the effort split too, so
 * `nanogpt/coding-router:high` stays one id when the catalog has it.
 */
export function parseRoutedModelString(
	modelStr: string,
	options?: ModelStringParseOptions,
): RoutedModelString | undefined {
	const trimmed = modelStr.trim();
	const literal = parseLiteralFirst(trimmed, options);
	if (literal && options?.isLiteralModelId?.(literal.provider, literal.id)) return { ...literal, upstream: undefined };
	const routing = splitUpstreamRouting(trimmed);
	if (!routing) return literal ? { ...literal, upstream: undefined } : undefined;
	const parsed = parseLiteralFirst(routing.base.trim(), options);
	return parsed ? { ...parsed, upstream: routing.upstream } : undefined;
}

/** {@link parseModelString}, keeping a proven literal id whole even when it ends in a strict effort word. */
function parseLiteralFirst(
	modelStr: string,
	options?: ModelStringParseOptions,
): Omit<RoutedModelString, "upstream"> | undefined {
	const slash = modelStr.indexOf("/");
	if (slash > 0) {
		const provider = modelStr.slice(0, slash);
		const id = modelStr.slice(slash + 1);
		if (options?.isLiteralModelId?.(provider, id)) return { provider, id };
	}
	return parseModelString(modelStr, options);
}
