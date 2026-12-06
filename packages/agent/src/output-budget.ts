import { type AssistantMessage, type Context, type Model, OPENAI_MAX_OUTPUT_TOKENS, type Tool } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stopsOutputAtContextWindow } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { stringifyJson } from "@oh-my-pi/pi-utils";
import { findRequestUsageAnchor, usageTailStart } from "./compaction/transcript-tokens";
import type { Tokenizer } from "./tokenizer";

/** Smallest output cap {@link fitOutputTokensToContextWindow} will request. */
export const MIN_FITTED_OUTPUT_TOKENS = 1024;

/**
 * Local counts are padded by 1/this before sizing the output cap: the
 * provider's tokenizer can disagree with ours by a few percent, and
 * undercounting reproduces the overflow this guards against. This is a
 * tokenizer-error margin on locally counted text only (provider-reported
 * usage is exact), not a context reserve; compaction's own reserve
 * (`resolveBudgetReserveTokens`) still decides when to compact.
 */
const PROMPT_ESTIMATE_MARGIN_DIVISOR = 10;

/**
 * Chat-template framing charged per locally counted message. `Tokenizer.countMessage`
 * counts content only, but every template wraps each message in role markers and
 * separators, and tool results in response wrappers: about 5 tokens per merged
 * Qwen3 `<tool_response>` or Llama 3 turn, 10–15 for harmony or Mistral tool results.
 * The proportional margin scales with content, so many short messages (a turn's
 * parallel tool results) leave this uncovered. Provider-anchored messages need no
 * charge: the host's own report already includes their framing.
 */
export const MESSAGE_FRAMING_TOKENS = 16;

/**
 * Per-request framing no message count sees: the generation prompt, the anchoring turn's
 * end marker, reasoning wrappers (measured at +11 to +42 tokens against a 262,144-token
 * host). {@link countContextOverrun} charges it to the smallest request; a fitted cap's
 * {@link outputFitReserveTokens} covers it many times over.
 */
export const REQUEST_FRAMING_TOKENS = 64;

/**
 * Least room {@link fitOutputTokensToContextWindow} leaves unused between the estimated
 * prompt and the window; larger windows reserve 2% of themselves instead
 * ({@link outputFitReserveTokens}). Self-hosted servers (vLLM, SGLang) render the prompt
 * through the model's own chat template and counted 2 to 1,527 tokens more than the local
 * estimate, so caps fitted to within a 64-token headway of the window came back as 400s on
 * the first request. The reserve replaces that headway rather than adding to it: it already
 * covers the {@link REQUEST_FRAMING_TOKENS} the headway was sized for.
 */
export const MIN_OUTPUT_FIT_RESERVE_TOKENS = 4096;

/** Windows reserve 1/this of themselves (2%) once that exceeds {@link MIN_OUTPUT_FIT_RESERVE_TOKENS}. */
const OUTPUT_FIT_RESERVE_WINDOW_DIVISOR = 50;

/** Tokens a fitted output cap leaves unused below `contextWindow`: `max(4096, ⌈2% of the window⌉)`. */
export function outputFitReserveTokens(contextWindow: number): number {
	return Math.max(MIN_OUTPUT_FIT_RESERVE_TOKENS, Math.ceil(contextWindow / OUTPUT_FIT_RESERVE_WINDOW_DIVISOR));
}

/**
 * Output cap for a request, so prompt plus output stays inside the model's
 * context window.
 *
 * Chat Completions-style providers (DeepSeek, OpenAI, vLLM, ...) reject a
 * request whose prompt tokens plus `max_tokens` exceed the window. Every
 * request asks for `model.maxTokens` of output by default, so without this a
 * large model output cap (DeepSeek V4: ~384k of a ~1M window) makes every
 * request fail once the prompt passes window minus output cap, long before
 * compaction triggers, and side turns (`/btw`, recaps) have no overflow
 * recovery at all.
 *
 * The prompt size is the provider's own report from the newest trustworthy
 * assistant turn (see {@link findRequestUsageAnchor}) plus a local count of
 * only the messages appended after it; the whole context is counted locally
 * only when no turn can anchor (fresh or freshly rewritten context). Local
 * counts carry a proportional tokenizer margin plus
 * {@link MESSAGE_FRAMING_TOKENS} per message.
 *
 * Returns `maxTokens` unchanged when the requested cap already fits, the
 * model declares no window, the host ends generation at the window itself
 * instead of rejecting the request (`stops-output-at-context-window`, e.g.
 * Claude 4.5+ on the Claude API), or nothing would be requested (including an
 * OpenRouter-hosted model with no caller cap: the transport omits the catalog
 * default there so each upstream self-caps, and a fitted value would turn into
 * an explicit cap that filters upstreams). Otherwise returns the remaining room
 * minus {@link outputFitReserveTokens}, never below {@link MIN_FITTED_OUTPUT_TOKENS}
 * and never above the requested cap; a prompt that fills the whole window still
 * overflows and is left to the caller's compaction. Near a full window the floor
 * means a turn can stop on `length` instead of failing with a 400, and a small
 * window whose reserve leaves less than the floor gets the floor.
 *
 * Lives here, not next to the default in pi-ai's `mapOptionsForApi`, because
 * pi-ai has no tokenizer; callers apply it in their `streamFn` (coding-agent
 * does so in its shared settings-aware wrapper).
 *
 * Not fixed: Anthropic budget-thinking transports raise `max_tokens` back to
 * at least the thinking budget plus a fallback buffer downstream
 * (`ensureMaxTokensForThinking`), so a fitted cap below that is overridden
 * and the request can still exceed the window as before.
 */
export function fitOutputTokensToContextWindow(
	model: Model,
	context: Context,
	maxTokens: number | undefined,
	tokenizer: Tokenizer,
): number | undefined {
	if (maxTokens === undefined && omitsDefaultOutputCap(model.compat)) return undefined;
	const requested = maxTokens ?? model.maxTokens;
	const contextWindow = model.contextWindow;
	if (!requested || !contextWindow || contextWindow <= 0) return maxTokens;
	if (stopsOutputAtContextWindow(model)) return maxTokens;

	const room = contextWindow - countPromptTokens(context, tokenizer) - outputFitReserveTokens(contextWindow);
	if (room >= requested) return maxTokens;
	return Math.min(requested, Math.max(MIN_FITTED_OUTPUT_TOKENS, room));
}

/**
 * Output cap for the single replay of a request that `failed` because prompt plus its output
 * cap overran the host's context window ({@link AIError.parseOutputCapOverflow}). `maxTokens`
 * is the cap handed to the transport, undefined when it sent the model default; `sentCap` is
 * the cap the request body carried, when the caller saw it. Transports clamp `maxTokens` to the
 * model's output cap, OpenAI-compatible ones also to their own ceiling, so the replay shrinks
 * the smallest of the three: shrinking a larger option would send the same clamped cap again.
 *
 * When the host reported its prompt count, the room it leaves is exact: the cap is that room
 * minus {@link outputFitReserveTokens}, never below {@link MIN_FITTED_OUTPUT_TOKENS} and never
 * above the room, so a prompt that leaves the host less than the floor is still replayed with
 * all of it. Otherwise the cap is half the failed one, never below the floor. A body the caller
 * never saw, such as one an auth gateway builds (`transport: "pi-native"`) under its own model's
 * endpoint policy, is halved at the least it could have carried: the OpenAI-compatible ceiling
 * at its default, {@link OPENAI_MAX_OUTPUT_TOKENS}, since endpoint policy can only swap that for
 * the model's own cap; the replay is then smaller than whatever the gateway sent. Undefined when
 * the failure is anything else, the transport sent no cap, the host's own prompt count leaves no
 * output room at all (a real overflow, compaction's job), or the new cap would not be smaller.
 */
export function refitOutputTokensAfterOverflow(
	model: Model,
	maxTokens: number | undefined,
	failed: AssistantMessage,
	sentCap?: number,
): number | undefined {
	if (model.omitMaxOutputTokens) return undefined;
	const requested = maxTokens ?? (omitsDefaultOutputCap(model.compat) ? undefined : model.maxTokens);
	if (!requested) return undefined;
	const overflow = AIError.parseOutputCapOverflow(failed, model.contextWindow ?? undefined);
	if (!overflow) return undefined;
	const sent = Math.min(requested, model.maxTokens || Number.POSITIVE_INFINITY, sentCap ?? Number.POSITIVE_INFINITY);
	const contextWindow = Math.min(
		overflow.contextWindow ?? Number.POSITIVE_INFINITY,
		model.contextWindow || Number.POSITIVE_INFINITY,
	);
	if (overflow.inputTokens !== undefined && Number.isFinite(contextWindow)) {
		const room = contextWindow - overflow.inputTokens;
		if (room <= 0) return undefined;
		const cap = Math.min(room, Math.max(MIN_FITTED_OUTPUT_TOKENS, room - outputFitReserveTokens(contextWindow)));
		return cap < sent ? cap : undefined;
	}
	const carried = sentCap === undefined ? Math.min(sent, defaultOutputCeiling(model.compat)) : sent;
	const cap = Math.max(MIN_FITTED_OUTPUT_TOKENS, Math.floor(carried / 2));
	return cap < carried ? cap : undefined;
}

/**
 * Ceiling an OpenAI-compatible transport clamps every output cap to unless the endpoint accepts
 * the model's full cap (`clampOutputToModelMax`); other transports clamp to the model's cap alone.
 */
function defaultOutputCeiling(compat: Model["compat"] | undefined): number {
	return compat !== undefined && "clampOutputToModelMax" in compat
		? OPENAI_MAX_OUTPUT_TOKENS
		: Number.POSITIVE_INFINITY;
}

/** OpenRouter hosts drop the catalog default cap unless the endpoint always needs one. */
function omitsDefaultOutputCap(compat: Model["compat"] | undefined): boolean {
	return (
		compat !== undefined && "isOpenRouterHost" in compat && compat.isOpenRouterHost && !compat.alwaysSendMaxTokens
	);
}

/**
 * Framing tokens (system prompt, tool definitions) memoized per array: these
 * are stable identities for the life of a turn, so side turns and repeat
 * requests do not re-stringify and re-tokenize them. Length is part of the key
 * to catch in-place growth.
 */
const framingCounts = new WeakMap<readonly unknown[], { tokenizer: Tokenizer; length: number; tokens: number }>();

function countFraming(items: readonly unknown[] | undefined, tokenizer: Tokenizer, fragments: () => string[]): number {
	if (!items || items.length === 0) return 0;
	const cached = framingCounts.get(items);
	if (cached && cached.tokenizer === tokenizer && cached.length === items.length) return cached.tokens;
	const tokens = tokenizer.countTokens(fragments());
	framingCounts.set(items, { tokenizer, length: items.length, tokens });
	return tokens;
}

function toolFragments(tools: readonly Tool[]): string[] {
	const fragments: string[] = [];
	for (const tool of tools) fragments.push(tool.name, tool.description, stringifyJson(tool.parameters) ?? "");
	return fragments;
}

function withMargin(localTokens: number): number {
	return localTokens + Math.ceil(localTokens / PROMPT_ESTIMATE_MARGIN_DIVISOR);
}

/** Provider-anchored prompt size; falls back to a full local count when nothing anchors. */
function countPromptTokens(context: Context, tokenizer: Tokenizer): number {
	const { messages } = context;
	const anchor = findRequestUsageAnchor(messages);
	if (!anchor) {
		return withMargin(countContextTokens(context, tokenizer)) + messages.length * MESSAGE_FRAMING_TOKENS;
	}
	const tailStart = usageTailStart(messages, anchor.index);
	let tail = 0;
	for (let index = tailStart; index < messages.length; index++) {
		tail += tokenizer.countMessage(messages[index]);
	}
	return anchor.tokens + withMargin(tail) + (messages.length - tailStart) * MESSAGE_FRAMING_TOKENS;
}

function countContextTokens(context: Context, tokenizer: Tokenizer): number {
	return countFramingTokens(context, tokenizer) + tokenizer.countMessages(context.messages);
}

/** System prompt and tool schemas: the request prefix outside `messages`. */
function countFramingTokens(context: Context, tokenizer: Tokenizer): number {
	const { systemPrompt, tools, inactiveTools } = context;
	return (
		countFraming(systemPrompt, tokenizer, () => [...(systemPrompt ?? [])]) +
		countFraming(tools, tokenizer, () => toolFragments(tools ?? [])) +
		// Anthropic replays retired tool definitions, so they are prompt too.
		countFraming(inactiveTools, tokenizer, () => toolFragments(inactiveTools ?? []))
	);
}

/**
 * Local prompt count of `context` when it leaves `model` no room for the
 * smallest output the transport requests, else `undefined` (also when the
 * window is unknown). Counting stops at the first message past the window, so
 * the count is a floor.
 *
 * Unlike {@link fitOutputTokensToContextWindow}, no usage anchor is trusted:
 * history re-expanded behind a native compaction the model cannot replay
 * carries reports describing the compacted prefix. Nor is a tokenizer margin
 * or the fit's {@link outputFitReserveTokens} added: a caller refuses on this
 * verdict, so only a clear overrun counts, and a near-full request is still
 * left to the provider.
 */
export function countContextOverrun(context: Context, model: Model, tokenizer: Tokenizer): number | undefined {
	const contextWindow = model.contextWindow;
	if (!contextWindow || contextWindow <= 0) return undefined;
	const budget = contextWindow - REQUEST_FRAMING_TOKENS - MIN_FITTED_OUTPUT_TOKENS;
	let tokens = countFramingTokens(context, tokenizer);
	for (const message of context.messages) {
		if (tokens > budget) break;
		// Encrypted reasoning bytes overstate what the provider bills; a floor leaves them out.
		tokens += tokenizer.countMessage(message, { excludeEncryptedReasoning: true });
	}
	return tokens > budget ? tokens : undefined;
}
