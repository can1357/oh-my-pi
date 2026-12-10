import { AsyncLocalStorage } from "node:async_hooks";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import type { CatalogPolicyInputs, ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import {
	budgetDemotedToolContext,
	extractStructuredDemotedThinking,
	formatDemotedToolContext,
	renderDemotedThinking,
} from "../dialect/demotion";
import { ThinkingInbandScanner } from "../dialect/thinking";
import type {
	Api,
	AssistantMessage,
	DeveloperMessage,
	KnownApi,
	Message,
	Model,
	TextContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "../types";
import {
	type DemotedThinkingCarrier,
	demotedThinkingSource,
	isDemotedThinking,
	kCarriedReasoning,
	kDemotedThinking,
	kSyntheticUser,
	type SyntheticUserCarrier,
} from "../utils/block-symbols";
import { dropReasoningDetailsEnvelopes } from "../utils/reasoning-source";

const enum ToolCallStatus {
	/** A tool result has already been emitted for this tool call; later duplicates must be skipped. */
	Resolved = 1,
	/** A synthetic aborted result was emitted; later real results must be skipped. */
	Aborted = 2,
}

/**
 * Maximum tool-call id length the strictest replay provider accepts.
 *
 * Anthropic requires `^[a-zA-Z0-9_-]+$` with a 64-char cap; Google and Codex
 * `normalizeToolCallId` implementations cap individual id segments to the same
 * 64-char ceiling. Replacement ids minted here flow back through
 * `convertAnthropicMessages` (and friends) unchanged, so the `_dupN` suffix
 * MUST not push a normalized id past this bound.
 */
export const MAX_TOOL_CALL_ID_LENGTH = 64;

/** Replace unsupported tool-call ID characters and cap the result for strict replay providers. */
export function normalizeToolCallId(id: string, maxLength = MAX_TOOL_CALL_ID_LENGTH): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, maxLength);
}

const TOOL_CALL_ID_PATTERN = new RegExp(`^[a-zA-Z0-9_-]{1,${MAX_TOOL_CALL_ID_LENGTH}}$`);

/** Whether `id` already satisfies the strict 1–64 `[a-zA-Z0-9_-]` tool-call ID contract. */
export function isValidToolCallId(id: string): boolean {
	return TOOL_CALL_ID_PATTERN.test(id);
}

/**
 * OpenAI Responses-family APIs mint composite tool ids (`call_id|item_id`);
 * opaque Chat Completions ids do not (openai-completions preserves same-model
 * ids verbatim as provider correlation tokens), so ONLY these origins may be
 * canonicalized to their `call_` component for pairing.
 */
export function isResponsesFamilyApi(api: Api | undefined): boolean {
	return api === "openai-responses" || api === "openai-codex-responses" || api === "azure-openai-responses";
}

/**
 * The wire `call_id` component of a (possibly composite) Responses id: the
 * FIRST segment before `|`. A degenerate `|itemId` (empty call half, pipe at
 * index 0) keeps its full id so unrelated empty-half ids never collapse onto
 * one empty-string bucket.
 */
export function responsesCallComponent(id: string): string {
	const pipe = id.indexOf("|");
	return pipe <= 0 ? id : id.slice(0, pipe);
}

/**
 * Origin classification for tool-call ids, tracked per CONCRETE id rather than
 * by a global prefix set. Two facts drive whether an id may be canonicalized to
 * its `call_` component for pairing:
 *
 *  - `responsesComponents`: the `call_` components of ids provably minted by a
 *    Responses-family assistant turn (keyed off the source message `api`).
 *  - `opaqueCompositeCallIds`: the FULL ids of pipe-bearing tool calls from a
 *    NON-Responses (opaque Chat Completions) assistant turn. openai-completions
 *    preserves these verbatim as provider correlation tokens; the `|` is
 *    literal, so they must pair by raw equality even when their `call_` prefix
 *    happens to collide with a Responses component seen elsewhere in history.
 *
 * Scoping by concrete id (not merely a shared prefix) is load-bearing (#10284):
 * an earlier Responses `call_A` must not license canonicalizing later same-model
 * Chat Completions ids `call_A|first` / `call_A|second` onto one `call_A`
 * bucket, which would collapse two distinct opaque calls and steer a lone
 * `call_A|second` result onto the wrong call.
 */
interface ToolCallOriginScope {
	responsesComponents: ReadonlySet<string>;
	opaqueCompositeCallIds: ReadonlySet<string>;
}

/**
 * Record one assistant turn's tool-call ids into the origin-scope sets.
 *
 * Called from the normalization map (`transformMessages`) in document order, on
 * the SAME post-transform content that message emits, so the two sets cover
 * every assistant turn exactly once and hold its post-normalization, pre-dedup
 * ids (`_dupN` replacements minted later by dedup are never scope members).
 * Both sets are only read via `.has`, so ordering is inert.
 */
function recordToolCallOriginScope(
	msg: AssistantMessage,
	content: Readonly<AssistantMessage["content"]>,
	responsesComponents: Set<string>,
	opaqueCompositeCallIds: Set<string>,
): void {
	const responsesOrigin = isResponsesFamilyApi(msg.api);
	for (const block of content) {
		if (block.type !== "toolCall") continue;
		if (responsesOrigin) responsesComponents.add(responsesCallComponent(block.id));
		else if (block.id.includes("|")) opaqueCompositeCallIds.add(block.id);
	}
}

/**
 * Canonical key for pairing a tool result with its assistant tool call.
 *
 * The OpenAI Codex/Responses APIs store a tool result's id as a composite
 * `<call_id>|<response_item_id>` (e.g. `call_ABC|fc_XYZ`), while the assistant
 * `toolCall` that produced it carries the plain `call_ABC` (or a composite with
 * a DIFFERENT item half). Keying both sides on the FIRST segment pairs them,
 * while NOT collapsing two distinct parallel calls whose results happen to
 * share a `response_item` (`fc_`) half.
 *
 * SCOPING (load-bearing, #10284): a pipe-bearing id is canonicalized to its
 * `call_` component ONLY when it is not itself a concrete opaque-origin call id
 * ({@link ToolCallOriginScope.opaqueCompositeCallIds}) and its component was
 * minted by a Responses-family turn ({@link ToolCallOriginScope.responsesComponents}).
 * A same-model Chat Completions id is an OPAQUE provider correlation token that
 * may itself contain `|` (openai-completions.ts preserves it verbatim);
 * splitting it would collapse two distinct opaque calls onto one bucket, so the
 * real result never pairs and the call is back-filled with a synthetic stub.
 * Opaque ids fall through to full-id keying, where the provider's own echoed
 * `tool_call_id` already pairs result to call by raw equality.
 *
 * Pairing keys are used only for lookup; the messages' own ids are left intact
 * so the provider encoder still receives the exact wire ids it expects.
 *
 * LOAD-BEARING INVARIANT: pairing correctness depends on the wire `call_id`
 * being unique per distinct tool call. The Codex Responses wire guarantees this
 * (distinct parallel calls carry distinct call_ids; only the `fc_` half varies),
 * and genuine cross-turn id reuse is `_dup`-suffixed on the call_ segment by
 * `deduplicateToolCallIds` (which this key preserves).
 */
function toolCallPairingKey(id: string, originScope: ToolCallOriginScope): string {
	const pipe = id.indexOf("|");
	if (pipe <= 0) return id;
	if (originScope.opaqueCompositeCallIds.has(id)) return id;
	const prefix = id.slice(0, pipe);
	return originScope.responsesComponents.has(prefix) ? prefix : id;
}

export function appendDuplicateSuffix(originalId: string, suffix: string, maxLength: number): string {
	// Responses-family ids are composites (`callId|itemId`): the wire call_id is
	// the FIRST segment (normalizeResponsesToolCallId splits on `|`), so the
	// suffix must land on every segment or the duplicate collapses back onto the
	// original call_id at encode time. The length budget applies per segment,
	// matching the per-segment caps of the provider normalizers.
	if (originalId.includes("|")) {
		return originalId
			.split("|")
			.map(segment => appendSegmentDuplicateSuffix(segment, suffix, maxLength))
			.join("|");
	}
	return appendSegmentDuplicateSuffix(originalId, suffix, maxLength);
}

function appendSegmentDuplicateSuffix(segment: string, suffix: string, maxLength: number): string {
	if (segment.length + suffix.length <= maxLength) return `${segment}${suffix}`;
	const prefixBudget = Math.max(0, maxLength - suffix.length);
	return `${segment.slice(0, prefixBudget)}${suffix}`;
}

type PendingToolResultRewrite = { replacementId: string } | undefined;

/** A real (non-synthetic) tool result filed at its position in the transformed transcript. */
interface IndexedToolResult {
	index: number;
	msg: ToolResultMessage;
	consumed: boolean;
}

/**
 * File a SURVIVING (post-dedup) tool result into the request-wide index.
 *
 * Called from the dedup pass, once per tool result message, at the position the
 * message occupies in that pass's output array — so the entries and their order
 * describe the transcript the request will actually carry.
 * The caller passes the pairing key for the id that survived the pass (a `_dup`
 * rewrite changes it), which is what the consumers downstream must pair against.
 */
function indexToolResult(
	msg: ToolResultMessage,
	index: number,
	key: string,
	realToolResultsById: Map<string, IndexedToolResult[]>,
): void {
	const entry: IndexedToolResult = { index, msg, consumed: false };
	const entries = realToolResultsById.get(key);
	if (entries) entries.push(entry);
	else realToolResultsById.set(key, [entry]);
}

/**
 * Outputs of {@link deduplicateToolCallIds}.
 *
 * Both indexes describe the pass's OWN output — a `_dup` rewrite changes ids — so
 * callers read them only after the pass completes, and no caller can hand in a
 * pre-filled container.
 */
interface DeduplicatedToolCallIds {
	messages: Message[];
	/** Every real tool result filed at its position, keyed by pairing key. */
	realToolResultsById: Map<string, IndexedToolResult[]>;
	/** Pairing key of every `tool_use` id the pass left standing. */
	validToolUseIds: Set<string>;
}

function deduplicateToolCallIds(
	messages: Message[],
	originScope: ToolCallOriginScope,
	maxToolCallIdLength: number,
	duplicateSuffixPrefix: string,
): DeduplicatedToolCallIds {
	const seenToolCallIds = new Map<string, number>();
	const pendingToolResultRewrites = new Map<string, PendingToolResultRewrite[]>();
	const realToolResultsById = new Map<string, IndexedToolResult[]>();
	const validToolUseIds = new Set<string>();

	const enqueueToolResultRewrite = (id: string, rewrite: PendingToolResultRewrite): void => {
		const rewrites = pendingToolResultRewrites.get(id);
		if (rewrites) {
			rewrites.push(rewrite);
			return;
		}
		pendingToolResultRewrites.set(id, [rewrite]);
	};

	const transformed = messages.map((msg, index) => {
		if (msg.role === "toolResult") {
			// Pair on the call_ component: a composite result id
			// (`call_X|fc_Y`) must find the rewrite enqueued under its assistant
			// call's canonical id. Raw-string keying here misses the composite,
			// so the `_dup` remap silently no-ops and a reused call_id's later
			// result is dropped downstream.
			const key = toolCallPairingKey(msg.toolCallId, originScope);
			const rewrites = pendingToolResultRewrites.get(key);
			if (!rewrites || rewrites.length === 0) {
				indexToolResult(msg, index, key, realToolResultsById);
				return msg;
			}

			const rewrite = rewrites.shift();
			if (rewrites.length === 0) pendingToolResultRewrites.delete(key);
			if (rewrite) {
				const rewritten = { ...msg, toolCallId: rewrite.replacementId };
				indexToolResult(
					rewritten,
					index,
					toolCallPairingKey(rewritten.toolCallId, originScope),
					realToolResultsById,
				);
				return rewritten;
			}
			indexToolResult(msg, index, key, realToolResultsById);
			return msg;
		}

		if (msg.role !== "assistant") return msg;

		// Ids this turn has already touched; scopes the "drop carried-over pending
		// rewrites" step to an id's FIRST occurrence per turn, so multiple blocks
		// of the same id within one turn still accumulate as duplicates. Empty
		// sets always miss `.has`, so turns with no tool call allocate nothing.
		let idsTouchedInTurn: Set<string> | undefined;
		let contentChanged = false;
		const content = msg.content.map(block => {
			if (block.type !== "toolCall") return block;

			// Route all dedup bookkeeping by the call_ component so a plain
			// assistant id and a composite result id (`call_X` / `call_X|fc_Y`)
			// share one counter + rewrite queue. The `_dup` SUFFIX still lands on
			// the full wire id via `appendDuplicateSuffix` (below) — only the
			// KEYING is canonical, so emitted ids are unchanged.
			const blockKey = toolCallPairingKey(block.id, originScope);

			// Drop any pending rewrites carried over from a prior assistant turn
			// for this id on its first appearance this turn. When a later turn
			// re-emits the same id, the older duplicate call's expected result
			// never landed in time — the second pass synthesizes
			// "No result provided" for it, and the upcoming real result(id) must
			// route to one of THIS turn's calls. Without this guard the older
			// `_dup` id would steal the next result.
			if (!idsTouchedInTurn?.has(blockKey)) {
				(idsTouchedInTurn ??= new Set()).add(blockKey);
				pendingToolResultRewrites.delete(blockKey);
			}

			const previousCount = seenToolCallIds.get(blockKey) ?? 0;
			if (previousCount === 0) {
				seenToolCallIds.set(blockKey, 1);
				enqueueToolResultRewrite(blockKey, undefined);
				return block;
			}

			let duplicateIndex = previousCount;
			let replacementId = appendDuplicateSuffix(
				block.id,
				`${duplicateSuffixPrefix}${duplicateIndex}`,
				maxToolCallIdLength,
			);
			while (seenToolCallIds.has(toolCallPairingKey(replacementId, originScope))) {
				duplicateIndex += 1;
				replacementId = appendDuplicateSuffix(
					block.id,
					`${duplicateSuffixPrefix}${duplicateIndex}`,
					maxToolCallIdLength,
				);
			}
			seenToolCallIds.set(blockKey, duplicateIndex + 1);
			seenToolCallIds.set(toolCallPairingKey(replacementId, originScope), 1);
			enqueueToolResultRewrite(blockKey, { replacementId });
			contentChanged = true;
			return { ...block, id: replacementId };
		});

		// Surviving `tool_use` pairing keys, read off the SAME post-dedup content the
		// pass emits — a rewrite changes the id, so the keys must come from here and
		// not from the input message. Recorded before the early-out because
		// `!contentChanged` still returns element-identical content.
		for (const block of content) {
			if (block.type !== "toolCall") continue;
			validToolUseIds.add(toolCallPairingKey(block.id, originScope));
		}

		if (!contentChanged) return msg;
		return { ...msg, content: dropReasoningDetailsEnvelopes(content) };
	});

	return { messages: transformed, realToolResultsById, validToolUseIds };
}

/** Default for providers without an authored tool-name policy and native OpenAI Responses history. */
const MAX_TOOL_CALL_NAME_LENGTH = 128;
const STRICT_TOOL_CALL_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const GOOGLE_TOOL_CALL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_.:-]*$/;
/** Any character some provider accepts in a declared tool name, for checks with no target. */
const ANY_PROVIDER_TOOL_CALL_NAME_RE = /^[a-zA-Z0-9_.:-]+$/;

interface ToolCallNameLimits {
	allowedName: RegExp;
	maxLength: number;
}

/**
 * Charset and length a tool-call name must meet to replay to `model`. Without a
 * target, a name passes when any provider could declare it.
 */
function toolCallNameLimits(model: CatalogPolicyInputs | undefined): ToolCallNameLimits {
	if (!model) return { allowedName: ANY_PROVIDER_TOOL_CALL_NAME_RE, maxLength: MAX_TOOL_CALL_NAME_LENGTH };
	const policy = resolveCatalogPolicy(model);
	return {
		allowedName: policy.toolCallNameCharset === "google" ? GOOGLE_TOOL_CALL_NAME_RE : STRICT_TOOL_CALL_NAME_RE,
		maxLength:
			typeof policy.toolCallNameMaxLength === "number" ? policy.toolCallNameMaxLength : MAX_TOOL_CALL_NAME_LENGTH,
	};
}

/**
 * Whether a tool-call name cannot be replayed to the target: missing, empty,
 * longer than its declaration limit, or containing a character outside its
 * declaration charset. Models emit such names when the name slot carries
 * invocation text (whitespace, NULs) or an invented internal URL (`proc://*`).
 *
 * Without a target, use the OpenAI Responses native-history constraints.
 */
export function isMalformedToolCallName(
	name: unknown,
	allowedName = STRICT_TOOL_CALL_NAME_RE,
	maxLength = MAX_TOOL_CALL_NAME_LENGTH,
): boolean {
	return typeof name !== "string" || name.length > maxLength || !allowedName.test(name);
}

function isMalformedToolCallId(id: unknown): boolean {
	return typeof id !== "string" || id.trim().length === 0;
}

/**
 * Collect the non-empty tool names declared in `tools` so replay sanitization
 * keeps history for tools the current request explicitly declares on the wire
 * (for example, dotted names like `power.state` on OpenAI-compatible servers).
 */
export function collectDeclaredToolNames(tools?: readonly Pick<Tool, "name">[]): ReadonlySet<string> | undefined {
	if (!tools || tools.length === 0) return undefined;
	const names = new Set<string>();
	for (const tool of tools) {
		if (typeof tool.name === "string" && tool.name.trim().length > 0) {
			names.add(tool.name);
		}
	}
	return names.size > 0 ? names : undefined;
}

function isMalformedToolCall(
	block: { id: string; name: string },
	allowedName: RegExp,
	maxLength: number,
	declaredToolNames?: ReadonlySet<string>,
): boolean {
	if (isMalformedToolCallId(block.id)) return true;
	if (declaredToolNames?.has(block.name)) return false;
	return isMalformedToolCallName(block.name, allowedName, maxLength);
}

/** Whether the target's sanitizer will remove a call and invalidate this turn's reasoning envelope. */
function hasMalformedToolCalls(
	msg: AssistantMessage,
	{ allowedName, maxLength }: ToolCallNameLimits,
	declaredToolNames?: ReadonlySet<string>,
): boolean {
	for (const block of msg.content) {
		if (block.type === "toolCall" && isMalformedToolCall(block, allowedName, maxLength, declaredToolNames)) {
			return true;
		}
	}
	return false;
}

/**
 * Drop assistant `toolCall` blocks with an empty / whitespace-only `id` or a `name`
 * the target provider cannot declare (see {@link isMalformedToolCallName}),
 * the `toolResult` messages they point at, and any assistant turn that has no
 * replayable content left.
 *
 * Models occasionally emit malformed calls such as `{ "name": "", "arguments": "{}" }`
 * (observed: GLM-5.2 + thinking on long turns, #3458) or a structurally valid
 * `toolCall` whose provider/native passthrough id never materialized (`id: ""`).
 * The agent loop rejects or skips these at execution time, but the malformed block
 * and its error tool-result can stay in `currentContext.messages`, so every
 * subsequent request replays them. Every provider validates the call shape —
 * Anthropic 400s on `tool_use.name` / `tool_use.id` (alongside an orphan
 * `tool_result`), OpenAI Chat Completions 400s on malformed
 * `tool_calls[i].function.*` — wedging the session in a 400 loop until manual
 * `/clear`. Gateways also hand back the model's whole invocation text as the
 * name (observed: a 9654-char script and a NUL-separated `bash\0arg\0…` string
 * from GLM-5.3); OpenAI Responses rejects any replayed `input[N].name` over
 * 128 characters with `string_above_max_length`.
 *
 * When `declaredToolNames` is provided, calls whose non-empty `name` is
 * explicitly declared for the outgoing request survive even if the name uses
 * characters outside the target's strict default regex (such as dotted names
 * accepted by OpenAI-compatible servers).
 *
 * Run before any other transform so the rest of the pipeline never sees a
 * malformed call. Idempotent for the same target: a re-run on an already-sanitized
 * list returns the input untouched.
 */
function sanitizeMalformedToolCalls(
	messages: Message[],
	model: Model,
	declaredToolNames?: ReadonlySet<string>,
): Message[] {
	const limits = toolCallNameLimits(model);
	// Fast path: skip the rewrite entirely when nothing is malformed.
	let hasMalformed = false;
	for (const msg of messages) {
		if (msg.role !== "assistant" || !hasMalformedToolCalls(msg, limits, declaredToolNames)) continue;
		hasMalformed = true;
		break;
	}
	if (!hasMalformed) return messages;
	const { allowedName, maxLength } = limits;

	// Positional FIFO pairing within one assistant→tool-result window: a tool-call
	// id can repeat across history when an OpenAI-Responses composite id
	// (`callId|itemId`) collapses on the wire to the same `callId` (see
	// `deduplicateToolCallIds` + `transform-messages-dedup`). A set-based "drop
	// every result for this id" loses the real output for the surviving valid
	// occurrence whenever one duplicate is malformed. Track each `toolCall`
	// occurrence's malformed-ness on a per-id queue and pop on matching
	// `toolResult`, but clear the queues at every non-result boundary so a
	// malformed call whose rejection result never arrived cannot consume a later
	// valid call's real result when the id is reused.
	const dropQueues = new Map<string, boolean[]>();
	const result: Message[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			dropQueues.clear();
			const filtered: AssistantMessage["content"] = [];
			for (const block of msg.content) {
				if (block.type === "toolCall") {
					const malformed = isMalformedToolCall(block, allowedName, maxLength, declaredToolNames);
					const queue = dropQueues.get(block.id);
					if (queue) queue.push(malformed);
					else dropQueues.set(block.id, [malformed]);
					if (malformed) continue;
				}
				filtered.push(block);
			}
			if (filtered.length === 0) continue;
			result.push(
				filtered.length === msg.content.length ? msg : { ...msg, content: dropReasoningDetailsEnvelopes(filtered) },
			);
			continue;
		}
		if (msg.role === "toolResult") {
			const queue = dropQueues.get(msg.toolCallId);
			if (queue && queue.length > 0) {
				const drop = queue.shift() === true;
				if (queue.length === 0) dropQueues.delete(msg.toolCallId);
				if (drop) continue;
			}
			result.push(msg);
			continue;
		}
		dropQueues.clear();
		result.push(msg);
	}
	return result;
}

/**
 * Whether {@link transformMessages} drops `msg` from every replay: a turn cut
 * off by `length` / `error` / `aborted` that carries no text and no tool call.
 */
export function shouldDropTruncatedThinkingOnlyAssistant(msg: AssistantMessage): boolean {
	const isTruncatedStop = msg.stopReason === "length" || msg.stopReason === "error" || msg.stopReason === "aborted";
	return isTruncatedStop && !msg.content.some(block => block.type === "toolCall" || block.type === "text");
}

/**
 * Whether `msg` reaches a replay as an assistant turn, so it can be the latest
 * surviving one: {@link sanitizeMalformedToolCalls} drops its malformed tool
 * calls, then {@link shouldDropTruncatedThinkingOnlyAssistant} a truncated
 * turn left with no text and no tool call. On an already sanitized list this
 * is `!shouldDropTruncatedThinkingOnlyAssistant(msg)`. Pass the target `model`
 * to apply its tool-name limits; without one, any provider-declarable name survives.
 */
export function isSurvivingAssistant(
	msg: AssistantMessage,
	model?: Model,
	declaredToolNames?: ReadonlySet<string>,
): boolean {
	const isTruncatedStop = msg.stopReason === "length" || msg.stopReason === "error" || msg.stopReason === "aborted";
	if (msg.content.length === 0) return !isTruncatedStop;
	const { allowedName, maxLength } = toolCallNameLimits(model);
	return msg.content.some(block =>
		block.type === "toolCall"
			? !isMalformedToolCall(block, allowedName, maxLength, declaredToolNames)
			: !isTruncatedStop || block.type === "text",
	);
}

/** Whether `msg` carries mid-conversation Anthropic request controls (`clearAt`, `effort`, `toolChanges`). */
export function hasAnthropicMessageControls(msg: Message): boolean {
	if (msg.role !== "developer" || msg.providerPayload?.type !== "anthropicMessage") return false;
	const { clearAt, effort, toolChanges } = msg.providerPayload;
	return clearAt !== undefined || effort !== undefined || (toolChanges !== undefined && toolChanges.length > 0);
}

/**
 * Whether a `user` or `developer` message emits a non-tool-result wire turn
 * that ends an assistant tool loop instead of being dropped as empty.
 */
export function isReplayTurnBoundary(msg: Message): boolean {
	if (msg.role === "assistant" || msg.role === "toolResult") return false;
	if (hasAnthropicMessageControls(msg)) return true;
	if (typeof msg.content === "string") return msg.content.trim().length > 0;
	return msg.content.some(block => (block.type === "text" && block.text.trim().length > 0) || block.type === "image");
}

function getLatestSurvivingAssistantIndex(
	messages: readonly Message[],
	model: Model,
	declaredToolNames?: ReadonlySet<string>,
): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const msg = messages[index]!;
		if (msg.role === "assistant" && isSurvivingAssistant(msg, model, declaredToolNames)) {
			return index;
		}
	}
	return -1;
}

export function isAnthropicMessagesModel(model: Model): model is Model<"anthropic-messages"> {
	return model.api === "anthropic-messages";
}

/** Whether `turn` came from `model` itself: its own turns replay their native reasoning unchanged. */
export function isSameModelTurn(
	turn: Pick<AssistantMessage, "provider" | "api" | "model">,
	model: Pick<Model, "provider" | "api" | "id">,
): boolean {
	return turn.provider === model.provider && turn.api === model.api && turn.model === model.id;
}

/**
 * Whether an API's encoder runs {@link transformMessages} against the target
 * model itself, so {@link isSameModelTurn} decides what replays. Agent proxies
 * encode through an inner model or their own path; extension APIs are not
 * listed and count as `false`. Exhaustive, so a new API must decide.
 */
const DIRECT_REPLAY_APIS: Record<KnownApi, boolean> = {
	"openai-completions": true,
	"openai-responses": true,
	openrouter: true,
	"openai-codex-responses": true,
	"azure-openai-responses": true,
	"anthropic-messages": true,
	"bedrock-converse-stream": true,
	"google-generative-ai": true,
	"google-vertex": true,
	"google-interactions": true,
	"ollama-chat": true,
	"apple-foundation-models": true,
	"cursor-agent": false,
	"factory-droid-agent": false,
	"gitlab-duo-agent": false,
	"devin-agent": false,
	"antigravity-acp": false,
	"kiro-api": true,
};

/**
 * Whether {@link transformMessages} certainly drops `turn`'s opaque reasoning
 * payload (thinking signatures, redacted thinking) on its way to `model`:
 * another model's turn on a directly encoded wire keeps neither, except
 * Anthropic-messages to Anthropic-messages, where deployment and signing
 * rules may keep them. `false` when the payload may survive.
 */
export function dropsForeignReasoningPayload(
	turn: Pick<AssistantMessage, "provider" | "api" | "model">,
	model: Pick<Model, "provider" | "api" | "id">,
): boolean {
	if ((DIRECT_REPLAY_APIS as Partial<Record<Api, boolean>>)[model.api] !== true) return false;
	if (model.api === "anthropic-messages" && turn.api === "anthropic-messages") return false;
	return !isSameModelTurn(turn, model);
}

/**
 * Targets that have proven they read unsigned foreign thinking when replayed
 * natively. This is a semantic-carry allowlist only: OpenAI-compatible
 * `reasoning_content` schema requirements and llama.cpp cache-prefix replay are
 * handled by their encoders and MUST NOT make foreign thinking look meaningful.
 */
function targetReadsForeignThinking(model: Model, compat: Model["compat"]): boolean {
	if (compat === undefined) return false;
	if (model.api === "anthropic-messages") {
		return "replayUnsignedThinking" in compat && compat.replayUnsignedThinking === true;
	}
	if (model.api !== "openai-completions") return false;
	if (!("thinkingFormat" in compat)) return false;
	if (compat.requiresThinkingAsText) return false;
	return model.reasoning && compat.thinkingFormat === "zai";
}

/**
 * Whether chat completions (`convertMessages`) writes the model's own past
 * thinking under `compat`: as Mistral content parts, demoted text, or a
 * reasoning field. Otherwise it drops it.
 */
export function completionsSendsOwnThinking(
	model: { reasoning?: boolean },
	compat: Pick<
		ResolvedOpenAICompat,
		| "mistralReasoningContentParts"
		| "requiresThinkingAsText"
		| "requiresReasoningContentForToolCalls"
		| "thinkingFormat"
		| "replayReasoningContent"
	>,
): boolean {
	return Boolean(
		compat.mistralReasoningContentParts ||
		compat.requiresThinkingAsText ||
		compat.requiresReasoningContentForToolCalls ||
		(compat.thinkingFormat === "zai" && model.reasoning) ||
		compat.replayReasoningContent,
	);
}

/**
 * Whether the target's encoder already replays the target's own plaintext
 * reasoning in a native slot. Reasoning carried from another host of the same
 * model (`carriesReasoning`) takes exactly that path, so this is derived from
 * the flags the encoders branch on rather than declared per host:
 * - chat completions writes a reasoning field or content part for thinking
 *   blocks only under these flags; otherwise it drops them.
 * - the Responses wire replays reasoning items unless history is filtered, and
 *   hosts that require reasoning replay already receive id-less plaintext
 *   items from omp (the `requiresReasoningContent*` safety net). OpenRouter's
 *   chat fallback shares the tool-call flag.
 * - Devin sends every turn's thinking in the prompt's `thinking` field.
 * Anthropic-format targets that accept unsigned thinking already read it via
 * `targetReadsForeignThinking`; Bedrock and Google reject or ignore unsigned
 * reasoning, and Codex hosts no portable family.
 */
function targetReplaysPlaintextReasoning(model: Model, compat: Model["compat"]): boolean {
	if (!model.reasoning || compat === undefined) return false;
	if (model.api === "devin-agent") return true;
	if (!("requiresReasoningContentForToolCalls" in compat)) return false;
	switch (model.api) {
		case "openai-completions":
			return !compat.requiresThinkingAsText && completionsSendsOwnThinking(model, compat);
		case "openrouter":
			return !compat.filterReasoningHistory && compat.requiresReasoningContentForToolCalls;
		case "openai-responses":
			return (
				!compat.filterReasoningHistory &&
				(compat.requiresReasoningContentForToolCalls || compat.requiresReasoningContentForAllAssistantTurns)
			);
		default:
			return false;
	}
}

/** Every reasoning idiom {@link ThinkingInbandScanner} heals opens with one of these characters. */
const LEADING_REASONING_OPENER = /^\s*[<`]/;

/**
 * The text block demoted reasoning becomes. One shape for every demotion site:
 * `isDemotedThinking` counting, the final-block `trimEnd()` and the completions
 * flatten separator all rely on it.
 */
function demotedThinkingBlock(model: Model, thinking: string): TextContent & DemotedThinkingCarrier {
	return { type: "text", text: renderDemotedThinking(model.id, thinking), [kDemotedThinking]: thinking };
}

/**
 * Split reasoning another model wrote into its visible text (`<think>…</think>`
 * or another idiom {@link ThinkingInbandScanner} heals) into demoted-thinking
 * blocks. Official OpenAI / Codex streams skip live healing, so such spans are
 * stored as plain text. Replayed to an Anthropic-dialect target unsplit, they
 * reach Claude's `reasoning_extraction` classifier and survive the
 * `omitDemotedReasoning` retry; marked as demoted, they are counted and omitted
 * like any other foreign reasoning.
 *
 * Only the leading run of reasoning spans is split, and only when it closes:
 * a block that opens with prose, leaves a tag span open, or opens another span
 * after its visible answer began stays as written (`undefined`). An unclosed
 * ` ```thinking ` fence runs to the end of the block, as the live healer reads it.
 */
function splitInbandThinking(text: string, model: Model): (TextContent & DemotedThinkingCarrier)[] | undefined {
	if (!LEADING_REASONING_OPENER.test(text)) return undefined;
	const scanner = new ThinkingInbandScanner();
	const blocks: (TextContent & DemotedThinkingCarrier)[] = [];
	let visible = "";
	let open = false;
	let split = false;
	let visibleSeen = false;
	const pushVisible = (): void => {
		if (visible.trim().length > 0) blocks.push({ type: "text", text: visible });
		visible = "";
	};
	for (const event of [...scanner.feed(text), ...scanner.flush()]) {
		if (event.type === "text") {
			visibleSeen ||= event.text.trim().length > 0;
			visible += event.text;
		} else if (event.type === "thinkingStart") {
			// Only the leading run of spans is reasoning; a span after visible text is quoted prose.
			if (visibleSeen) return undefined;
			open = true;
		} else if (event.type === "thinkingEnd") {
			open = false;
			split = true;
			pushVisible();
			if (event.thinking.trim().length === 0) continue;
			blocks.push(demotedThinkingBlock(model, event.thinking));
		}
	}
	if (!split || open) return undefined;
	pushVisible();
	return blocks;
}

function fallbackAnthropicToolCallId(originalId: string): string {
	return `toolu_${Bun.hash(originalId).toString(36)}`;
}

function normalizeAnthropicTargetToolCallId<TApi extends Api>(
	id: string,
	model: Model<TApi>,
	source: AssistantMessage,
	normalizeId?: (id: string, model: Model<TApi>, source: AssistantMessage) => string,
): string {
	if (isValidToolCallId(id)) return id;
	const normalized = normalizeId?.(id, model, source) ?? normalizeToolCallId(id);
	if (isValidToolCallId(normalized)) return normalized;
	return fallbackAnthropicToolCallId(id);
}

/**
 * Normalize tool call ID for cross-provider compatibility.
 * OpenAI Responses API generates IDs that are 450+ chars with special characters like `|`.
 * Anthropic APIs require IDs matching ^[a-zA-Z0-9_-]+$ (max 64 chars).
 *
 * For aborted/errored turns, this function:
 * - Preserves tool call structure (unlike converting to text summaries)
 * - Injects synthetic "aborted" tool results
 */
/**
 * Credential-shaped token patterns scrubbed from outbound provider traffic when
 * credential redaction is enabled. Exported so hosts can route the same shapes
 * through reversible obfuscation (keyed placeholders restored before local tool
 * execution) instead of the irreversible `[*_token_redacted]` rewrite below —
 * an irreversible placeholder echoed back in edit-tool `old_string` can never
 * match the real bytes on disk.
 */
export const SENSITIVE_TOKEN_RE =
	/(?<![a-zA-Z0-9_*-])(gh[opusr]_[a-zA-Z0-9_*]{36,}|github_pat_[a-zA-Z0-9_*]{36,}|glpat-[a-zA-Z0-9_*-]{20,}|sk-proj-[a-zA-Z0-9_*-]{36,}|sk-ant-[a-zA-Z0-9_*-]{36,}|sk-[a-zA-Z0-9_*-]{48,})(?![a-zA-Z0-9_*-])/gi;

function hasPlausibleCredentialEntropy(token: string): boolean {
	const lower = token.toLowerCase();
	const prefixLength = lower.startsWith("github_pat_")
		? "github_pat_".length
		: lower.startsWith("glpat-")
			? "glpat-".length
			: lower.startsWith("sk-proj-")
				? "sk-proj-".length
				: lower.startsWith("sk-ant-")
					? "sk-ant-".length
					: lower.startsWith("gh")
						? 4
						: 3;
	const secret = token.slice(prefixLength);
	if (/^\*+$/.test(secret)) return true;
	return [/[a-z]/, /[A-Z]/, /\d/, /[_-]/].filter(pattern => pattern.test(secret)).length >= 2;
}

/**
 * Whether outbound credential-pattern redaction is active outside any
 * {@link withCredentialRedaction} scope. Off by default; hosts opt in
 * explicitly (the coding agent wires this to the `secrets.enabled` setting).
 */
let credentialRedactionEnabled = false;

/** Per-request override of {@link credentialRedactionEnabled}; see {@link withCredentialRedaction}. */
const credentialRedactionScope = new AsyncLocalStorage<boolean>();

/** Redaction policy for the request being built: its scope's, else the process-wide switch. */
function isCredentialRedactionActive(): boolean {
	return credentialRedactionScope.getStore() ?? credentialRedactionEnabled;
}

/**
 * Toggle process-wide outbound credential-pattern redaction (requests outside
 * any {@link withCredentialRedaction} scope). When disabled (the default),
 * {@link redactSensitiveCredentials} and {@link redactSensitiveInObject} are
 * pass-throughs and outbound messages/system prompts leave the process
 * unmodified.
 */
export function configureCredentialRedaction(enabled: boolean): void {
	credentialRedactionEnabled = enabled;
}

/**
 * Runs `fn` with outbound credential-pattern redaction forced on or off for
 * every request it starts (including the async work those requests spawn),
 * overriding {@link configureCredentialRedaction}. Lets concurrent sessions in
 * one process each apply their own policy.
 */
export function withCredentialRedaction<T>(enabled: boolean, fn: () => T): T {
	return credentialRedactionScope.run(enabled, fn);
}

export function redactSensitiveCredentials(text: string): string {
	if (!isCredentialRedactionActive()) return text;
	return text.replace(SENSITIVE_TOKEN_RE, match => {
		if (!hasPlausibleCredentialEntropy(match)) return match;
		const lower = match.toLowerCase();
		if (lower.startsWith("gh")) {
			return "[github_token_redacted]";
		}
		if (lower.startsWith("gl")) {
			return "[gitlab_token_redacted]";
		}
		if (lower.startsWith("sk-ant-")) {
			return "[anthropic_token_redacted]";
		}
		if (lower.startsWith("sk")) {
			return "[openai_token_redacted]";
		}
		return "[token_redacted]";
	});
}

export function redactSensitiveInObject(val: unknown): { result: unknown; changed: boolean } {
	if (!isCredentialRedactionActive()) return { result: val, changed: false };
	if (typeof val === "string") {
		const redacted = redactSensitiveCredentials(val);
		return { result: redacted, changed: redacted !== val };
	}
	// Copy-on-write: history is re-redacted on every request and almost never
	// contains a credential, so unchanged subtrees are returned as-is.
	if (Array.isArray(val)) {
		let result: unknown[] | undefined;
		for (let i = 0; i < val.length; i++) {
			const sub = redactSensitiveInObject(val[i]);
			if (!sub.changed) continue;
			result ??= val.slice();
			result[i] = sub.result;
		}
		return result ? { result, changed: true } : { result: val, changed: false };
	}
	if (val !== null && typeof val === "object") {
		const entries = Object.entries(val);
		let result: Record<string, unknown> | undefined;
		for (const [k, v] of entries) {
			const sub = redactSensitiveInObject(v);
			if (!sub.changed) continue;
			result ??= Object.fromEntries(entries);
			result[k] = sub.result;
		}
		return result ? { result, changed: true } : { result: val, changed: false };
	}
	return { result: val, changed: false };
}

function redactSensitiveCredentialsInMessages(messages: Message[]): Message[] {
	if (!isCredentialRedactionActive()) return messages;
	return messages.map((msg): Message => {
		if (msg.role === "user" || msg.role === "developer") {
			const userMsg = msg as UserMessage | DeveloperMessage;
			if (typeof userMsg.content === "string") {
				const redacted = redactSensitiveCredentials(userMsg.content);
				if (redacted === userMsg.content) return msg;
				return { ...userMsg, content: redacted } as Message;
			}
			const contentArray = userMsg.content;
			let changed = false;
			const content = contentArray.map((block): UserMessage["content"][number] => {
				if (block.type === "text") {
					const redacted = redactSensitiveCredentials(block.text);
					if (redacted !== block.text) {
						changed = true;
						return { ...block, text: redacted };
					}
				}
				return block;
			});
			return (changed ? { ...userMsg, content } : userMsg) as Message;
		}

		if (msg.role === "toolResult") {
			const toolResultMsg = msg as ToolResultMessage;
			let changed = false;
			const content = toolResultMsg.content.map((block): ToolResultMessage["content"][number] => {
				if (block.type === "text") {
					const redacted = redactSensitiveCredentials(block.text);
					if (redacted !== block.text) {
						changed = true;
						return { ...block, text: redacted };
					}
				}
				return block;
			});
			return (changed ? { ...toolResultMsg, content } : toolResultMsg) as Message;
		}

		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			let changed = false;
			// Rewritten thinking or arguments invalidate the turn's `reasoning_details`
			// envelope, which still holds the original text and call signatures.
			let replayStateChanged = false;
			const content = assistantMsg.content.map((block): AssistantMessage["content"][number] => {
				if (block.type === "text") {
					const redacted = redactSensitiveCredentials(block.text);
					if (redacted !== block.text) {
						changed = true;
						return { ...block, text: redacted };
					}
				} else if (block.type === "thinking") {
					const redacted = redactSensitiveCredentials(block.thinking);
					if (redacted !== block.thinking) {
						changed = true;
						replayStateChanged = true;
						return { ...block, thinking: redacted, thinkingSignature: undefined };
					}
				} else if (block.type === "toolCall") {
					if (block.arguments) {
						const { result: redactedArgs, changed: argsChanged } = redactSensitiveInObject(block.arguments);
						if (argsChanged) {
							changed = true;
							replayStateChanged = true;
							const castArgs =
								redactedArgs && typeof redactedArgs === "object" && !Array.isArray(redactedArgs)
									? (redactedArgs as Record<string, unknown>)
									: undefined;
							return {
								...block,
								arguments: castArgs,
								thoughtSignature: undefined,
							} as AssistantMessage["content"][number];
						}
					}
				}
				return block;
			});
			if (!changed) return assistantMsg as Message;
			return {
				...assistantMsg,
				content: replayStateChanged ? dropReasoningDetailsEnvelopes(content) : content,
			} as Message;
		}

		return msg;
	});
}

/** How a request replays other models' reasoning demoted to text; provider encoders forward these from their stream options. */
export interface DemotedReasoningOptions {
	/** Drop demoted foreign reasoning instead of replaying or relocating it. */
	omitDemotedReasoning?: boolean;
	/**
	 * On `classifierCotExtraction` targets, move the structured items of demoted
	 * foreign reasoning into the turn's tool result instead of dropping it.
	 * `omitDemotedReasoning` wins.
	 */
	relocateDemotedReasoning?: boolean;
}

function joinToolResults(group: ToolResultMessage[]): ToolResultMessage {
	const last = group[group.length - 1]!;
	if (group.length === 1) return last;
	// One result per call per user message: the joined result takes the newest status.
	return {
		...last,
		content: group.flatMap(result => result.content),
		isError: last.isError || last.status === "failed",
	};
}

function withoutStatus(result: ToolResultMessage): ToolResultMessage {
	const copy = { ...result };
	delete copy.status;
	return copy;
}

function lateResultMessage(result: ToolResultMessage): UserMessage {
	const status = result.status ? ` status="${result.status}"` : "";
	return {
		role: "user",
		content: [
			{ type: "text", text: `<late-result tool="${result.toolName}" call="${result.toolCallId}"${status}>` },
			...result.content,
			{ type: "text", text: "</late-result>" },
		],
		timestamp: result.timestamp,
	};
}

/**
 * Shape async tool results for the target. Results for one call inside a run of
 * consecutive tool results join into one (newest status wins). A result for a call
 * whose first result already landed is a late result: kept as a tool result when the
 * target replays async natively, else rendered as user text after the run. Without
 * native support `status` is stripped.
 */
function normalizeAsyncToolResults(messages: Message[], nativeAsyncTools: boolean): Message[] {
	const out: Message[] = [];
	// Every call seen so far -> whether its first result already landed.
	const openCalls = new Map<string, boolean>();
	let index = 0;
	while (index < messages.length) {
		const message = messages[index]!;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") openCalls.set(block.id, false);
			}
			out.push(message);
			index++;
			continue;
		}
		if (message.role !== "toolResult") {
			out.push(message);
			index++;
			continue;
		}
		const run = new Map<string, ToolResultMessage[]>();
		for (; index < messages.length; index++) {
			const candidate = messages[index]!;
			if (candidate.role !== "toolResult") break;
			const group = run.get(candidate.toolCallId);
			if (group) group.push(candidate);
			else run.set(candidate.toolCallId, [candidate]);
		}
		const late: UserMessage[] = [];
		for (const [callId, group] of run) {
			const result = joinToolResults(group);
			const landed = openCalls.get(callId);
			if (landed === false) openCalls.set(callId, true);
			if (landed === true && !nativeAsyncTools) {
				late.push(lateResultMessage(result));
				continue;
			}
			out.push(nativeAsyncTools || result.status === undefined ? result : withoutStatus(result));
		}
		out.push(...late);
	}
	return out;
}

export interface TransformMessagesOptions<TApi extends Api = Api> extends DemotedReasoningOptions {
	/**
	 * The target replays async tool calls natively (`status` on results, `wait` declared).
	 * Otherwise `status` is stripped and late results become user text.
	 */
	nativeAsyncTools?: boolean;
	maxNormalizedToolCallIdLength?: number;
	duplicateToolCallIdSuffixPrefix?: string;
	targetCompat?: Model<TApi>["compat"];
	targetCredentialId?: number;
	declaredToolNames?: ReadonlySet<string>;
}

export function transformMessages<TApi extends Api>(
	messages: Message[],
	model: Model<TApi>,
	normalizeToolCallId?: (id: string, model: Model<TApi>, source: AssistantMessage) => string,
	options?: TransformMessagesOptions<TApi>,
): Message[] {
	const {
		maxNormalizedToolCallIdLength = MAX_TOOL_CALL_ID_LENGTH,
		duplicateToolCallIdSuffixPrefix = "_dup",
		targetCompat = model.compat,
		targetCredentialId,
		declaredToolNames,
		omitDemotedReasoning = false,
		relocateDemotedReasoning = false,
	} = options ?? {};
	// Redact sensitive credential-like patterns from all outbound messages when
	// the host opted in via `configureCredentialRedaction` — prevents security
	// block errors from LLM providers (e.g. invalid_prompt).
	messages = redactSensitiveCredentialsInMessages(messages);

	// Drop assistant `toolCall` blocks whose id or name the target cannot replay
	// (and their matched `toolResult` messages) before anything else looks at
	// the history. Replaying them would 400 the target provider.
	messages = sanitizeMalformedToolCalls(messages, model, declaredToolNames);
	messages = normalizeAsyncToolResults(messages, options?.nativeAsyncTools === true);

	// Build a map of original tool call IDs to normalized IDs
	const toolCallIdMap = new Map<string, string>();
	// Responses-family assistant composite ids (`call_id|item_id`) normalized for
	// a cross-provider target keyed by their `call_id` component, so a paired
	// tool RESULT arriving with a DIFFERENT item half still resolves to the same
	// normalized id. Only Responses-origin ids populate this (opaque Chat
	// Completions ids pair by raw equality and must never be canonicalized).
	const responsesCompositeIdMap = new Map<string, string>();

	const latestSurvivingAssistantIndex = getLatestSurvivingAssistantIndex(messages, model, declaredToolNames);
	const invalidBoundThinkingAssistantIndexes = new Set<number>();
	if (model.thinking?.prefixBinding) {
		let latestRewriteAt: number | undefined;
		for (let index = 0; index < messages.length; index++) {
			const message = messages[index]!;
			if (message.role === "user" && message.historyRewriteAt !== undefined) {
				latestRewriteAt =
					latestRewriteAt === undefined
						? message.historyRewriteAt
						: Math.max(latestRewriteAt, message.historyRewriteAt);
			} else if (message.role === "toolResult" && message.prunedAt !== undefined) {
				latestRewriteAt =
					latestRewriteAt === undefined ? message.prunedAt : Math.max(latestRewriteAt, message.prunedAt);
			} else if (
				message.role === "assistant" &&
				latestRewriteAt !== undefined &&
				message.timestamp <= latestRewriteAt
			) {
				invalidBoundThinkingAssistantIndexes.add(index);
			}
		}
	}
	const targetHasReasoningSlot = targetReplaysPlaintextReasoning(model, targetCompat);
	const stripsForeignReasoning = resolveCatalogPolicy(model).classifierCotExtraction === true;
	// Targets with a CoT-extraction classifier take foreign reasoning out of
	// assistant prose: dropped, or with `relocateDemotedReasoning` moved into
	// bounded structured tool_result context; reasoning another model wrote
	// inline as `<think>` text must be marked the same way.
	const splitsInbandThinking = stripsForeignReasoning || preferredDialect(model.id) === "anthropic";
	const isClaudeTarget = classifyModel(model.provider, model.id, { lenient: true }).class === "anthropic";
	// Origin-scope sets, accumulated by the normalization map itself (below) so
	// the scope needs no second transcript walk. Only read via `.has`, so
	// iteration order is inert.
	const responsesComponents = new Set<string>();
	const opaqueCompositeCallIds = new Set<string>();
	// First pass: transform messages (thinking blocks, tool call ID normalization)
	const normalizedMessages = messages.map((msg, index) => {
		// User and developer messages pass through unchanged
		if (msg.role === "user" || msg.role === "developer") {
			return msg;
		}

		// Handle toolResult messages - normalize toolCallId if we have a mapping
		if (msg.role === "toolResult") {
			const exactNormalizedId = toolCallIdMap.get(msg.toolCallId);
			const normalizedId =
				exactNormalizedId ??
				(msg.toolCallId.includes("|")
					? responsesCompositeIdMap.get(responsesCallComponent(msg.toolCallId))
					: undefined);
			if (normalizedId && normalizedId !== msg.toolCallId) {
				return { ...msg, toolCallId: normalizedId };
			}
			return msg;
		}

		// Assistant messages need transformation check
		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			const isSameModel = isSameModelTurn(assistantMsg, model);
			// The same model on another host (or another id of the same model):
			// its full plaintext reasoning replays natively where the target has
			// a native slot, exactly as the target replays its own turns. Errored
			// turns keep the text fallback: Responses encoders skip their reasoning.
			// A router's reported serving model is the identity that produced the
			// reasoning, so it is what must match.
			const carriesSameModelReasoning =
				!isSameModel &&
				assistantMsg.stopReason !== "error" &&
				targetHasReasoningSlot &&
				carriesReasoning(
					{
						provider: assistantMsg.provider,
						api: assistantMsg.api,
						model: assistantMsg.upstreamModel ?? assistantMsg.model,
					},
					model,
				);

			const isAnthropicTarget = isAnthropicMessagesModel(model);
			// Anthropic's all-or-none contract on prior-turn thinking blocks
			// applies to every `anthropic-messages → anthropic-messages` replay,
			// not just the latest assistant turn. The legacy
			// `mustPreserveLatestAnthropicThinking` flag only honored it for the
			// latest turn; every prior turn fell through to the cross-API
			// text-demotion path whenever the conversation crossed a model id,
			// silently dropping the reasoning chain on continuation for custom
			// anthropic-messages providers configured via `models.yaml` and
			// session-level model swaps (#2257).
			const isAnthropicReplay = isAnthropicTarget && assistantMsg.api === "anthropic-messages";
			const sameAnthropicDeployment =
				isAnthropicReplay &&
				assistantMsg.provider === model.provider &&
				(model.compat.officialEndpoint || model.thinking?.prefixBinding === true);
			const isLatestSurvivingAssistant = index === latestSurvivingAssistantIndex;
			// Signature policy is a second axis. Anthropic cryptographically
			// binds reasoning signatures to its deployment and model lineage.
			// First-party deployments now accept same-deployment cross-model
			// signatures and drop blocks the target model cannot read. Signatures
			// still must be stripped when a signing endpoint boundary is crossed:
			//   * official Anthropic (source): the 3p target can't reverify a
			//     foreign signature and keeping it leaks continuation metadata
			//     for no benefit.
			//   * signing Anthropic (target): opaque signing proxies cannot prove
			//     they share the source deployment. Foreign signatures can trigger
			//     `400 Invalid signature in thinking block` (#4297).
			// 3p ↔ 3p replays preserve signatures because compatible providers
			// (Z.AI, DeepSeek, custom `models.yaml` providers) treat them as
			// opaque continuation hints rather than verified material; stripping
			// degrades the reasoning chain into unsigned/text on the next turn
			// (#2265). Source-side official detection uses the canonical catalog
			// provider id `"anthropic"` because assistant messages carry no
			// `baseUrl` — a user who manually points `provider: "anthropic"` at
			// a custom proxy via `models.yaml` will see signatures stripped, the
			// conservative direction (degraded reasoning, not broken requests).
			const isOfficialAnthropicSource = isAnthropicReplay && assistantMsg.provider === "anthropic";
			const isSigningAnthropicTarget = isAnthropicTarget && model.compat.signingEndpoint;
			// Signatures and redacted thinking are bound to the credential that minted them.
			// Unknown provenance preserves legacy replay for imported and older sessions.
			const foreignCredential =
				isSigningAnthropicTarget &&
				assistantMsg.credentialId !== undefined &&
				targetCredentialId !== undefined &&
				assistantMsg.credentialId !== targetCredentialId;
			// Thinking bound to another credential, or to a prefix a history rewrite
			// invalidated, is dropped. A model the catalog classes as non-Claude wrote
			// plain reasoning that neither binding governs, so its visible thinking
			// stays and replays as demoted text below. Claude's reasoning from another
			// host or account, and an unclassified model's (an opaque proxy may serve
			// Claude), keep being dropped.
			const thinkingBound = foreignCredential || invalidBoundThinkingAssistantIndexes.has(index);
			const needsSourceClass = thinkingBound || (isClaudeTarget && !isAnthropicReplay && !isSameModel);
			const sourceClass = needsSourceClass
				? classifyModel(assistantMsg.provider, assistantMsg.upstreamModel ?? assistantMsg.model, { lenient: true })
						.class
				: undefined;
			const keepsBoundThinking = thinkingBound && sourceClass !== "anthropic" && sourceClass !== "unknown";
			const signingAnthropicInvolved = isOfficialAnthropicSource || isSigningAnthropicTarget;
			// Compatible Anthropic-messages reasoning targets that accept
			// unsigned thinking natively (Z.AI, DeepSeek, the generic
			// `reasoning && !official` case in the compat builder). Used to keep
			// `redacted_thinking` siblings beside unsigned visible thinking on
			// targets that won't text-demote it.
			const replaysUnsignedAnthropicThinking = isAnthropicTarget && model.compat.replayUnsignedThinking;
			// Thinking signatures can be untrustworthy for two distinct reasons with very
			// different blast radii:
			//
			// 1. Aborted/errored turns: the stream stopped mid-block, so only the block
			//    that was streaming at the abort point — always the FINAL content block —
			//    can carry a partially-streamed (invalid) signature. Every earlier block
			//    completed: Anthropic delivers a block's signature at its
			//    `content_block_stop`, which necessarily fired before the next block began,
			//    so those signatures are whole and valid. Stripping them would needlessly
			//    discard a replayable thinking chain — e.g. interrupting during the visible
			//    text output after thinking already finished leaves a fully-signed thinking
			//    block that must be kept, or Anthropic rejects the replay with HTTP 400
			//    "Invalid `signature` in `thinking` block".
			//
			// 2. Abandoned tool-use turns: a turn that carries toolCall blocks but did NOT
			//    request tool execution (stopReason !== "toolUse" — e.g. adaptive-thinking
			//    Opus emitting tool calls and then ending on `end_turn`/`stop`). The agent
			//    loop pairs those calls with placeholder tool_results to keep the
			//    tool_use/tool_result contract valid. The turn completed cleanly, but its
			//    signatures are end_turn-bound and cannot be replayed in that synthesized
			//    continuation, so EVERY thinking signature is stripped.
			//
			// Latest abandoned turns are exempt because Anthropic requires thinking blocks
			// from its most recent response to remain byte-for-byte unmodified.
			const invalidStopReason = assistantMsg.stopReason === "aborted" || assistantMsg.stopReason === "error";
			const abandonedToolUse =
				!invalidStopReason &&
				assistantMsg.stopReason !== "toolUse" &&
				assistantMsg.content.some(b => b.type === "toolCall");
			const lastBlockIndex = assistantMsg.content.length - 1;

			const anthropicVisibleThinkingSurvivesReplay = (
				candidate: AssistantMessage["content"][number],
				candidateIndex: number,
			): boolean => {
				if (candidate.type !== "thinking") return false;
				if (!isAnthropicReplay) return false;
				if (isLatestSurvivingAssistant && abandonedToolUse) {
					return !(isSameModel && isSigningAnthropicTarget && !candidate.thinkingSignature?.trim());
				}
				const candidateSignatureUntrustworthy =
					abandonedToolUse || (invalidStopReason && candidateIndex === lastBlockIndex);
				const replaySignature =
					candidateSignatureUntrustworthy && candidate.thinkingSignature ? undefined : candidate.thinkingSignature;
				if (!replaySignature && (!candidate.thinking || candidate.thinking.trim() === "")) return false;
				if (isSameModel && isSigningAnthropicTarget && (!replaySignature || replaySignature.trim() === "")) {
					return false;
				}
				return true;
			};
			const hasVisibleAnthropicThinking = assistantMsg.content.some(candidate => candidate.type === "thinking");
			const dropsAllSameModelVisibleThinking =
				isAnthropicReplay &&
				isSameModel &&
				isSigningAnthropicTarget &&
				hasVisibleAnthropicThinking &&
				!assistantMsg.content.some(anthropicVisibleThinkingSurvivesReplay);

			const transformedContent = assistantMsg.content.flatMap((block, blockIndex) => {
				if (
					thinkingBound &&
					(block.type === "redactedThinking" || (block.type === "thinking" && !keepsBoundThinking))
				) {
					return [];
				}
				if (block.type === "thinking") {
					// Only an aborted/errored turn's final (mid-stream) block can hold a
					// partial signature; abandoned tool-use turns strip all. Drop the
					// untrustworthy signature so the encoder can downgrade the block to text.
					const signatureUntrustworthy = abandonedToolUse || (invalidStopReason && blockIndex === lastBlockIndex);
					let sanitized: typeof block =
						signatureUntrustworthy && block.thinkingSignature
							? { ...block, thinkingSignature: undefined }
							: block;
					if (isAnthropicReplay) {
						// A signature is only replayable where its issuer can verify it.
						// Same-provider replays (including cross-model-id switches within
						// official Anthropic — pinned by the prefill suite) keep the
						// latest turn byte-for-byte per Anthropic's rule for its own most
						// recent response. A latest turn minted by a DIFFERENT provider
						// is not "Anthropic's own response": its signature can never
						// verify on a signing Anthropic target and wedges the session
						// with `400 Invalid signature in thinking block` on every
						// attempt until the poisoned turn ages out of the replay window
						// (observed live: a kimi-code/k3 turn replayed to official
						// Anthropic after a session-level model switch mid tool-loop).
						const crossProviderSource = assistantMsg.provider !== model.provider;
						// Latest abandoned turn: Anthropic's byte-for-byte rule forbids
						// even stripping a signature on the latest message — but only
						// for turns the target's own provider issued.
						// The rule binds signed blocks only: an unsigned same-model block
						// cannot replay natively on a signing target, so it is dropped
						// like on every other turn (see below), never demoted to text.
						if (isLatestSurvivingAssistant && abandonedToolUse && !crossProviderSource) {
							if (isSameModel && isSigningAnthropicTarget && !block.thinkingSignature?.trim()) return [];
							return block;
						}
						// Preserve same-deployment signatures and let Anthropic perform
						// its one-way model compatibility check. Across deployments,
						// strip stale signatures so the encoder applies the target's
						// unsigned-thinking policy. 3p ↔ 3p replays keep opaque
						// signatures as continuation metadata (#2265).
						const staleSignature =
							!sameAnthropicDeployment && (isLatestSurvivingAssistant ? crossProviderSource : !isSameModel);
						if (staleSignature && signingAnthropicInvolved && sanitized.thinkingSignature) {
							sanitized = { ...sanitized, thinkingSignature: undefined };
						}
						// Drop blocks with neither a signature anchor nor any text —
						// nothing for the next turn to replay.
						if (!sanitized.thinkingSignature && (!sanitized.thinking || sanitized.thinking.trim() === "")) {
							return [];
						}
						// Same-model Anthropic replay to a signature-enforcing endpoint
						// requires valid signatures to natively replay thinking blocks.
						// Both undefined and empty string signatures are invalid and must
						// be dropped entirely — not demoted to text. Demotion would cause
						// the reasoning_extraction safety classifier to refuse the response.
						if (
							isSameModel &&
							isSigningAnthropicTarget &&
							(!sanitized.thinkingSignature || sanitized.thinkingSignature.trim() === "")
						) {
							return [];
						}
						// Cross-provider/cross-deployment Anthropic-wire reasoning whose
						// signature was stripped cannot replay natively on a signing
						// `classifierCotExtraction` target; route it through the same
						// strip/relocate path as cross-API foreign reasoning.
						if (
							stripsForeignReasoning &&
							!sameAnthropicDeployment &&
							!replaysUnsignedAnthropicThinking &&
							(!sanitized.thinkingSignature || sanitized.thinkingSignature.trim() === "")
						) {
							return demotedThinkingBlock(model, sanitized.thinking);
						}
						return sanitized;
					}
					// Cross-API target: same-model replay keeps signatures untouched
					// (the encoder needs them for native replay; an OpenAI encrypted
					// reasoning blob has empty text but a load-bearing signature).
					if (isSameModel && sanitized.thinkingSignature) return sanitized;
					// Nothing left for the next turn to replay: drop empty/no-anchor
					// thinking blocks before the cross-model paths.
					if (!sanitized.thinking || sanitized.thinking.trim() === "") return [];
					if (isSameModel) return sanitized;
					// Claude's reasoning from a non-Anthropic wire (e.g. `cursor-agent` or
					// Bedrock Converse) carries no signature an Anthropic-messages or
					// cross-API Claude target can verify. Replaying it as `signature: ""`
					// on an unflagged custom Claude proxy 400s upstream, while demoting
					// Claude's own unsigned trace to text risks `reasoning_extraction`
					// refusals (#21933). Unclassified selectors on agent-proxy wires
					// (`DIRECT_REPLAY_APIS[api] === false`, e.g. `cursor/default`) may
					// also serve Claude without Anthropic signatures and drop for the
					// same reason, while unclassified direct-API models (`models.yml`,
					// Ollama, llama.cpp) keep text demotion. User-addressed `narration`
					// blocks convert to plain text so cross-wire switches preserve prose.
					const isAgentProxySource =
						(DIRECT_REPLAY_APIS as Partial<Record<Api, boolean>>)[assistantMsg.api] === false;
					if (
						isClaudeTarget &&
						(sourceClass === "anthropic" ||
							(isAgentProxySource && sourceClass === "unknown" && !sanitized.thinkingSignature?.trim()))
					) {
						return sanitized.narration ? { type: "text" as const, text: sanitized.thinking } : [];
					}
					// Cross-model + cross-API: preserve native thinking only for
					// targets proven to read unsigned foreign reasoning (Z.AI-format
					// OpenAI-compatible targets, plus Anthropic-compatible
					// `replayUnsignedThinking`). Tool-call schema requirements and
					// llama.cpp cache-prefix replay are orthogonal encoder concerns;
					// keeping inert foreign CoT native for those flags loses the
					// canonical visible-text fallback without adding model context.
					if (targetReadsForeignThinking(model, targetCompat)) {
						return sanitized.thinkingSignature ? { ...sanitized, thinkingSignature: undefined } : sanitized;
					}
					// Same model from another host: keep the full trace natively, minus
					// the signature and item id bound to the host that minted them.
					// Only blocks their parser confirmed as the model's own trace carry;
					// summaries and blocks of unknown provenance keep the text fallback.
					if (carriesSameModelReasoning && sanitized.summary === false) {
						return { type: "thinking" as const, thinking: sanitized.thinking, [kCarriedReasoning]: true };
					}
					// Other cross-API targets (openai-responses encrypted blobs, google
					// thought parts, anthropic-target from a non-Anthropic source, or any
					// reasoning-disabled target) can't replay an unsigned thinking block:
					// the native reasoning slot either rejects a foreign signature or — as
					// verified end-to-end against Gemini 3 — silently discards unsigned
					// thought content (it is neither recalled nor influences generation).
					// Demote to text so the reasoning survives as context, wrapped in the
					// TARGET model's own canonical thinking-block dialect (e.g. a ```thinking
					// fence for Gemini) so it reads as reasoning rather than bare prose the
					// model might mimic.
					// Mark the demoted block (symbol-keyed, never serialized) instead of
					// baking a separator into its text: the openai-completions flatten —
					// the one consumer that joins adjacent text blocks into a single
					// string — inserts a paragraph break after marked blocks, so the
					// bare Anthropic-dialect output (or any dialect's wrapped output
					// whose closing tag isn't a natural word boundary) can't glue onto
					// the following visible-text block, while ordinary adjacent text
					// blocks stitched from streaming / bridges / imported transcripts
					// stay byte-identical. A separator baked into the block text would
					// leak to non-flattening targets: Anthropic/Bedrock reject a
					// terminal assistant message whose text ends with whitespace.
					return demotedThinkingBlock(model, sanitized.thinking);
				}

				if (block.type === "redactedThinking") {
					// Redacted thinking is native-only. Keep it for same-model
					// signed replay, for the latest byte-for-byte turn issued by the
					// target's own provider, or for compatible targets that will
					// also emit sibling unsigned thinking natively. Drop it when the
					// matching visible thinking was discarded, or when visible
					// thinking was stripped and will be demoted to text — a foreign
					// redacted payload can no more verify on a signing target than a
					// foreign visible signature can, even on the latest turn.
					if (isAnthropicReplay) {
						if (dropsAllSameModelVisibleThinking) return [];
						if (
							isSameModel ||
							sameAnthropicDeployment ||
							(isLatestSurvivingAssistant && assistantMsg.provider === model.provider) ||
							replaysUnsignedAnthropicThinking
						) {
							return block;
						}
						return [];
					}
					if (isSameModel) return block;
					return [];
				}

				if (block.type === "anthropicServerTool") {
					// Anthropic requires native server-tool calls and results to be
					// replayed unchanged. They are meaningful only to the provider
					// that produced them; every cross-provider target drops them.
					if (isAnthropicReplay && assistantMsg.provider === model.provider) return block;
					return [];
				}

				if (block.type === "fallback") {
					// Server-side-fallback boundary marker (Anthropic beta
					// `server-side-fallback-2026-06-01`). Keep it for every
					// Anthropic-messages target: `convertAnthropicMessages` decides
					// per request whether the marker can go on the wire (official
					// endpoint + beta opt-in), and when it cannot, the boundary is
					// what tells it which model's signed reasoning to keep. Every
					// other API rejects the block or throws in its converter.
					if (isAnthropicTarget) return block;
					return [];
				}

				if (block.type === "image") {
					// Assistant images are display artifacts. No provider accepts them
					// in an assistant replay turn; the native Responses result remains
					// in providerPayload for OpenAI replay.
					return [];
				}

				if (block.type === "text") {
					if (isSameModel) return block;
					if (splitsInbandThinking) {
						const split = splitInbandThinking(block.text, model);
						if (split) return split;
					}
					return {
						type: "text" as const,
						text: block.text,
					};
				}

				if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					let normalizedToolCall: ToolCall = toolCall;

					if (!isSameModel && toolCall.thoughtSignature) {
						normalizedToolCall = { ...toolCall, thoughtSignature: undefined };
					}

					let normalizedId: string | undefined;
					if (isAnthropicTarget) {
						// Custom same-model endpoints own opaque correlation IDs; official
						// endpoints and cross-model replays require Anthropic-valid IDs.
						if (!isSameModel || model.compat.officialEndpoint) {
							normalizedId = normalizeAnthropicTargetToolCallId(
								toolCall.id,
								model,
								assistantMsg,
								normalizeToolCallId,
							);
						}
					} else if (!isSameModel && normalizeToolCallId) {
						normalizedId = normalizeToolCallId(toolCall.id, model, assistantMsg);
					}

					if (normalizedId !== undefined) {
						if (normalizedId !== toolCall.id) {
							toolCallIdMap.set(toolCall.id, normalizedId);
							normalizedToolCall = { ...normalizedToolCall, id: normalizedId };
						}
						// Record the Responses call-component → emitted-id mapping
						// EVEN WHEN the assistant id is plain and normalization is
						// identity. A composite RESULT (`call_A|fc_R`) for a plain
						// Responses call `call_A` still needs this mapping to resolve
						// onto the emitted id; without it the result stays composite
						// and the target sees a call `call_A` beside a result
						// `call_A|fc_R`, breaking call/result correspondence (and, on
						// Anthropic, the id char rules).
						if (isResponsesFamilyApi(assistantMsg.api)) {
							responsesCompositeIdMap.set(responsesCallComponent(toolCall.id), normalizedId);
						}
					}

					return normalizedToolCall;
				}

				return block;
			});

			// A demoted-thinking block that survived as the message's final block can
			// still end with the thinking text's own trailing whitespace (bare
			// Anthropic-dialect demotion copies it verbatim), and Anthropic rejects a
			// terminal assistant message whose text ends with trailing whitespace
			// ("final assistant content cannot end with trailing whitespace").
			// trimEnd() is safe: demoted text is synthesized context, never
			// byte-exact replay material.
			const finalBlock = transformedContent[transformedContent.length - 1];
			if (finalBlock?.type === "text" && isDemotedThinking(finalBlock)) {
				transformedContent[transformedContent.length - 1] = { ...finalBlock, text: finalBlock.text.trimEnd() };
			}

			// Record this turn's tool-call ids into the origin scope. Origin scope
			// must be complete before dedup reads it: filled here off the SAME
			// post-transform content this map emits, in document order, and never
			// read inside the map — so by the time the dedup pass consults it the
			// sets hold every assistant id, never a partial build.
			recordToolCallOriginScope(assistantMsg, transformedContent, responsesComponents, opaqueCompositeCallIds);

			return {
				...assistantMsg,
				content: transformedContent,
			};
		}
		return msg;
	});
	// Per-concrete-id origin classification — the only scope `toolCallPairingKey`
	// consults to decide whether a pipe-bearing id is a canonicalizable Responses
	// composite or an opaque Chat Completions token that pairs by raw equality.
	// The normalization map above fills both; naming the pair is all this does.
	const originScope: ToolCallOriginScope = { responsesComponents, opaqueCompositeCallIds };
	// All real tool results, keyed by pairing key, in document order. One id can
	// map to more than one result: compaction can fold an assistant `tool_use`
	// into a summary string while its `tool_result` survives, and a later turn may
	// reuse the id. The dedup pass files them at each result's position in its own
	// output array, so `takeRealToolResult` below pulls the earliest unconsumed
	// result positioned AFTER the call's assistant turn (an orphaned earlier
	// result is never pulled forward onto a later call).
	//
	// The set carries the `tool_use` pairing keys the dedup pass left standing.
	// Anthropic rejects `tool_result` blocks whose `tool_use_id` does not appear in
	// a prior `tool_use` block. After handoff/compaction folds an assistant turn
	// into a summary string, the user-side `toolResult` for that turn can survive
	// while the originating `tool_use` disappears — leaving an orphan that
	// triggers HTTP 400, which the second pass drops as unreplayable.
	const {
		messages: transformed,
		realToolResultsById,
		validToolUseIds,
	} = deduplicateToolCallIds(
		normalizedMessages,
		originScope,
		maxNormalizedToolCallIdLength,
		duplicateToolCallIdSuffixPrefix,
	);
	const takeRealToolResult = (id: string, afterIndex: number): ToolResultMessage | undefined => {
		const entries = realToolResultsById.get(toolCallPairingKey(id, originScope));
		if (!entries) return undefined;
		for (const entry of entries) {
			if (entry.consumed || entry.index <= afterIndex) continue;
			entry.consumed = true;
			return entry.msg;
		}
		return undefined;
	};

	// Second pass: ensure each surviving assistant tool call is immediately
	// followed by exactly one corresponding tool result.
	const result: Message[] = [];
	let pendingToolCalls: ToolCall[] = [];
	// Index of the assistant turn that declared `pendingToolCalls`; a pulled
	// result must be positioned after it (see `takeRealToolResult`).
	let pendingToolCallsStartIndex = -1;
	let pendingAbortedToolCalls = new Map<string, ToolCall>();
	let pendingAbortedTimestamp: number | undefined;
	let pendingAbortedStartIndex = -1;
	// Track which tool calls already have an emitted result so delayed/duplicate
	// toolResult messages cannot create a second provider-visible result.
	const toolCallStatus = new Map<string, ToolCallStatus>();

	const flushPendingToolCalls = (timestamp: number): void => {
		if (pendingToolCalls.length === 0) return;
		for (const tc of pendingToolCalls) {
			const statusKey = toolCallPairingKey(tc.id, originScope);
			if (toolCallStatus.has(statusKey)) continue;
			const realToolResult = takeRealToolResult(tc.id, pendingToolCallsStartIndex);
			if (realToolResult) {
				result.push(realToolResult);
				toolCallStatus.set(statusKey, ToolCallStatus.Resolved);
				continue;
			}
			result.push({
				role: "toolResult",
				toolCallId: tc.id,
				toolName: tc.name,
				content: [{ type: "text", text: "No result provided" }],
				isError: true,
				timestamp,
			} as ToolResultMessage);
			toolCallStatus.set(statusKey, ToolCallStatus.Resolved);
		}
		pendingToolCalls = [];
	};

	const flushPendingAbortedToolCalls = (): void => {
		if (pendingAbortedTimestamp === undefined) return;
		for (const tc of pendingAbortedToolCalls.values()) {
			const statusKey = toolCallPairingKey(tc.id, originScope);
			if (toolCallStatus.has(statusKey)) continue;
			const realToolResult = takeRealToolResult(tc.id, pendingAbortedStartIndex);
			if (realToolResult) {
				result.push(realToolResult);
				toolCallStatus.set(statusKey, ToolCallStatus.Resolved);
				continue;
			}
			result.push({
				role: "toolResult",
				toolCallId: tc.id,
				toolName: tc.name,
				content: [{ type: "text", text: "aborted" }],
				isError: true,
				timestamp: pendingAbortedTimestamp,
			} as ToolResultMessage);
			toolCallStatus.set(statusKey, ToolCallStatus.Aborted);
		}
		pendingAbortedToolCalls = new Map();
		pendingAbortedTimestamp = undefined;
	};

	for (let i = 0; i < transformed.length; i++) {
		const msg = transformed[i];
		const messageTimestamp = "timestamp" in msg && typeof msg.timestamp === "number" ? msg.timestamp : Date.now();

		if (msg.role === "assistant") {
			flushPendingToolCalls(messageTimestamp);
			flushPendingAbortedToolCalls();

			const assistantMsg = msg as AssistantMessage;

			// Drop assistant turns that carry no actionable content (no `text`, no `toolCall`)
			// AND were terminated by a truncating stop reason (`length` / `error` / `aborted`).
			// These are produced when the provider returns `stop_reason: "max_tokens"` (or a
			// stream error) mid-thinking, leaving a `[thinking]`-only message with a valid
			// signature but nothing for the next turn to anchor on. Keeping it creates
			// back-to-back assistant turns once the next response lands, which Anthropic
			// rejects with "messages.X.content.Y: `thinking` blocks in the latest assistant
			// message cannot be modified".
			//
			// `stopReason: "stop"` thinking-only messages are intentionally preserved: they
			// represent reasoning-only assistant turns used for replay round-trips
			// (OpenAI completions `reasoning_text`, Google signed thought parts).
			const originalMsg = messages[i]!;
			if (originalMsg.role === "assistant" && shouldDropTruncatedThinkingOnlyAssistant(originalMsg)) {
				continue;
			}

			const toolCalls = assistantMsg.content.filter(b => b.type === "toolCall") as ToolCall[];

			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				// Keep the assistant message with tool calls intact. Real tool results are
				// emitted immediately if available; otherwise synthesize aborted results
				// before the next turn boundary.
				result.push(msg);
				pendingAbortedToolCalls = new Map(
					toolCalls.map(toolCall => [toolCallPairingKey(toolCall.id, originScope), toolCall] as const),
				);
				pendingAbortedTimestamp = assistantMsg.timestamp;
				pendingAbortedStartIndex = i;
				continue;
			}

			if (toolCalls.length > 0) {
				pendingToolCalls = toolCalls;
				pendingToolCallsStartIndex = i;
			}

			result.push(msg);
		} else if (msg.role === "toolResult") {
			const resultKey = toolCallPairingKey(msg.toolCallId, originScope);
			if (toolCallStatus.has(resultKey)) {
				// Native async: a late result (status set) legitimately follows its resolved call.
				if (options?.nativeAsyncTools === true && msg.status !== undefined && validToolUseIds.has(resultKey)) {
					result.push(msg);
				}
				continue;
			}

			if (pendingAbortedToolCalls.has(resultKey)) {
				pendingAbortedToolCalls.delete(resultKey);
				toolCallStatus.set(resultKey, ToolCallStatus.Resolved);
				result.push(msg);
				continue;
			}

			if (pendingToolCalls.some(tc => toolCallPairingKey(tc.id, originScope) === resultKey)) {
				toolCallStatus.set(resultKey, ToolCallStatus.Resolved);
				result.push(msg);
				continue;
			}

			if (!validToolUseIds.has(resultKey)) {
				// Orphan `tool_result`: the originating `tool_use` is not present in the
				// transformed history (typically because handoff/compaction folded the
				// assistant message into a summary string while the user-side result
				// survived). Sending the block as-is would 400 the request, so it must
				// be dropped.
				//
				// If a pending tool-call window is still open (either normal or
				// aborted), the orphan cannot be replaced with a developer note here:
				//
				// * Anthropic requires the next message after an assistant `tool_use`
				//   to be the matching `tool_result`. Inserting a developer message
				//   would break that contiguity.
				// * Flushing pending aborted calls here would wedge synthetic results
				//   between the assistant turn and a real result that may still arrive
				//   inside the current contiguous result window.
				//
				// Drop the orphan silently in that case; the pending calls will be
				// resolved in their own contiguous result window or at the next boundary.
				if (
					pendingToolCalls.some(tc => !toolCallStatus.has(toolCallPairingKey(tc.id, originScope))) ||
					pendingAbortedToolCalls.size > 0
				) {
					continue;
				}
				// No pending tool-call window: safe to preserve the text payload so the
				// model still sees what the tool returned.
				//
				// The note is emitted with `role: "user"` rather than `role: "developer"`
				// because the developer role is elevated by some providers:
				//
				// * Ollama maps `developer` -> `system` (highest instruction priority).
				// * OpenAI chat-completions reasoning models forward `developer` as
				//   `developer` (above-user instruction priority).
				//
				// Stale, model-untrusted tool output must not gain instruction priority
				// above user/developer messages it lived alongside before compaction.
				// `user` role is mapped to plain user content by every provider, so the
				// content survives without ever being treated as an instruction the
				// model should obey.
				const textParts: string[] = [];
				for (const part of msg.content) {
					if (part.type === "text" && part.text.trim() !== "") textParts.push(part.text);
				}
				if (textParts.length > 0) {
					const errorAttr = msg.isError ? ' is-error="true"' : "";
					const note: UserMessage & SyntheticUserCarrier = {
						role: "user",
						content: `<stale-tool-result tool="${msg.toolName}" id="${msg.toolCallId}"${errorAttr}>\n${textParts.join("\n")}\n</stale-tool-result>`,
						timestamp: messageTimestamp,
					} as UserMessage;
					// Synthesized, not sent by the user: prompt-cache decimation counts
					// conversational turns and must skip this note.
					note[kSyntheticUser] = true;
					result.push(note);
				}
			}

			// The matching tool_use exists elsewhere, but this result is not in
			// the currently open result window. Emitting it here would break the
			// provider invariant; the first real result is pulled into the correct
			// slot by the pending-call flush instead.
		} else if (msg.role === "user" || msg.role === "developer") {
			flushPendingToolCalls(messageTimestamp);
			flushPendingAbortedToolCalls();
			result.push(msg);
		} else {
			flushPendingToolCalls(messageTimestamp);
			flushPendingAbortedToolCalls();
			result.push(msg);
		}
	}

	flushPendingToolCalls(Date.now());
	flushPendingAbortedToolCalls();

	const stripped = stripsForeignReasoning
		? stripDemotedThinking(result, { relocate: relocateDemotedReasoning && !omitDemotedReasoning })
		: result;
	const splitsToolCalls =
		targetCompat !== undefined && "splitToolCalls" in targetCompat && targetCompat.splitToolCalls;
	const replay = splitsToolCalls ? splitAssistantToolCalls(stripped) : stripped;
	const foldsUserText =
		targetCompat !== undefined && "foldUserAfterToolResult" in targetCompat && targetCompat.foldUserAfterToolResult;
	return foldsUserText ? foldUserMessagesIntoToolResults(replay) : replay;
}

/**
 * Take foreign demoted thinking out of assistant turns for targets whose
 * classifier refuses quoted reasoning (`classifierCotExtraction`).
 *
 * Dropped unless `relocate` is set; then the structured items of each turn
 * move into a bounded `Session context:` block on its `toolResult`. Prose-only
 * thoughts and turns without a `toolResult` (final answers whose visible text
 * already stands on its own) still drop their demoted blocks; relocated blocks
 * stay marked with `kDemotedThinking` so encoders can count them and strip them
 * on a refusal retry.
 */
function stripDemotedThinking(messages: Message[], options: { relocate: boolean }): Message[] {
	let hasDemoted = false;
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		if (msg.content.some(block => block.type === "text" && isDemotedThinking(block))) {
			hasDemoted = true;
			break;
		}
	}
	if (!hasDemoted) return messages;

	const out: Message[] = [];
	const attachments: Array<{ outIndex: number; extracted: string }> = [];

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role !== "assistant") {
			out.push(msg);
			continue;
		}
		const demotedTexts: string[] = [];
		const keptContent: AssistantMessage["content"] = [];
		for (const block of msg.content) {
			if (block.type === "text" && isDemotedThinking(block)) {
				const source = demotedThinkingSource(block) ?? block.text;
				if (source.trim().length > 0) demotedTexts.push(source);
			} else {
				keptContent.push(block);
			}
		}
		if (demotedTexts.length === 0) {
			out.push(msg);
			continue;
		}

		// Collect the turn's contiguous toolResult run so we know whether it can host
		// extracted structured context and avoid dropping an assistant turn with results.
		let resultEnd = i + 1;
		while (resultEnd < messages.length && messages[resultEnd].role === "toolResult") resultEnd++;
		const hasResults = resultEnd > i + 1;

		if (keptContent.length > 0 || hasResults) {
			out.push({ ...msg, content: keptContent });
		}
		if (!hasResults) continue;

		const outStart = out.length;
		let targetOutIndex = -1;
		for (let j = i + 1; j < resultEnd; j++) {
			const resultMsg = messages[j] as ToolResultMessage;
			if (targetOutIndex === -1 && !resultMsg.isError) targetOutIndex = out.length;
			out.push(resultMsg);
		}
		if (targetOutIndex === -1) targetOutIndex = outStart;
		i = resultEnd - 1;

		if (!options.relocate) continue;
		const extracted = demotedTexts.map(extractStructuredDemotedThinking).filter(Boolean).join("\n\n");
		if (extracted) attachments.push({ outIndex: targetOutIndex, extracted });
	}

	if (attachments.length === 0) return out;
	const budgeted = budgetDemotedToolContext(attachments.map(entry => entry.extracted));
	for (let k = 0; k < attachments.length; k++) {
		const kept = budgeted[k];
		if (!kept) continue;
		const targetIndex = attachments[k].outIndex;
		const target = out[targetIndex] as ToolResultMessage;
		const contextBlock: TextContent & DemotedThinkingCarrier = {
			type: "text",
			text: formatDemotedToolContext(kept),
			[kDemotedThinking]: kept,
		};
		out[targetIndex] = { ...target, content: [...target.content, contextBlock] };
	}
	return out;
}

/**
 * Replay each call of a multi-call assistant turn as its own assistant
 * message, directly followed by that call's result (`splitToolCalls`): Llama 3
 * chat templates served by vLLM reject an assistant message holding more than
 * one tool call. The turn's text and thinking stay with its first call. The
 * pieces drop the turn's native Responses items, which would replay the calls
 * side by side again.
 */
function splitAssistantToolCalls(messages: Message[]): Message[] {
	const split: Message[] = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		const calls = msg.role === "assistant" ? msg.content.filter(block => block.type === "toolCall") : [];
		if (msg.role !== "assistant" || calls.length < 2) {
			split.push(msg);
			continue;
		}
		const results: ToolResultMessage[] = [];
		for (let next = messages[i + 1]; next?.role === "toolResult"; next = messages[i + 1]) {
			results.push(next);
			i++;
		}
		const { providerPayload: _native, ...turn } = msg;
		const rest = msg.content.filter(block => block.type !== "toolCall");
		for (const [n, call] of calls.entries()) {
			split.push({ ...turn, content: n === 0 ? [...rest, call] : [call] });
			const at = results.findIndex(result => result.toolCallId === call.id);
			if (at >= 0) split.push(...results.splice(at, 1));
		}
		split.push(...results);
	}
	return split;
}

/**
 * Append each user/developer message that directly follows a tool result to
 * that result's content, so the request never continues with user text after
 * a function response (`foldUserAfterToolResult`). Folding every position, not
 * only the tail, keeps earlier turns byte-stable for prompt caching. Messages
 * carrying native provider history stay separate turns.
 */
function foldUserMessagesIntoToolResults(messages: Message[]): Message[] {
	const folded: Message[] = [];
	for (const msg of messages) {
		const previous = folded.at(-1);
		if (previous?.role !== "toolResult" || (msg.role !== "user" && msg.role !== "developer") || msg.providerPayload) {
			folded.push(msg);
			continue;
		}
		const content: ToolResultMessage["content"] =
			typeof msg.content === "string"
				? msg.content.trim() === ""
					? []
					: [{ type: "text", text: msg.content }]
				: msg.content;
		folded[folded.length - 1] = { ...previous, content: [...previous.content, ...content] };
	}
	return folded;
}
