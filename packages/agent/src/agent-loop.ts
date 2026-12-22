/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type ApiKeyResolution,
	type AudioContent,
	type ComputerAction,
	type ComputerSafetyCheck,
	type Context,
	EventStream,
	isApiKeyResolver,
	type Model,
	resolveApiKeyOnce,
	seedApiKeyResolver,
	streamSimple,
	stripSchemaDescriptions,
	type Tool,
	type ToolCallProviderMetadata,
	type ToolChoice,
	type ToolEffect,
	type ToolResultMessage,
	type ToolResultProviderMetadata,
	type TSchema,
	toolWireSchema,
	withRequestServiceTier,
	type UserMessage,
	type VideoReferenceContent,
	type VideoMetadataWireOutput,
	type VideoReadFrameOptions,
	type VideoReadMediaWireOutput,
} from "@oh-my-pi/pi-ai";
import {
	type Dialect,
	encodeInbandToolHistory,
	mintToolCallId,
	renderInbandToolPrompt,
	renderToolExamples,
	wrapInbandToolStream,
} from "@oh-my-pi/pi-ai/dialect";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { appendDuplicateSuffix, MAX_TOOL_CALL_ID_LENGTH } from "@oh-my-pi/pi-ai/providers/transform-messages";
import {
	type CursorExecResolvedCarrier,
	copyCursorExecResolved,
	getStreamingPartialJson,
	kCursorExecResolved,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { schemaDefinesProperty } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { stamp } from "@oh-my-pi/pi-ai/utils/schema/stamps";
import { allowsForcedToolChoice } from "@oh-my-pi/pi-ai/utils/tool-choice";
import {
	createHarmonyAuditEvent,
	detectHarmonyLeakInAssistantMessage,
	extractHarmonyRemoved,
	type HarmonyDetection,
	type HarmonyRecoveredToolCall,
	isHarmonyLeakMitigationTarget,
	recoverHarmonyToolCall,
	signalListLabel,
} from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { editPayloadTools, inbandSystemPrompt, restoreReplyText } from "@oh-my-pi/pi-ai/utils/tool-markup-defuse";
import { createDispatchRefusalRecord, type DispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import {
	cloneJsonTree,
	errorMessage,
	Laps,
	logger,
	sanitizeText,
	structuredCloneJSON,
	toError,
} from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { isExcludedFromContext } from "./message-context";
import { LiveSteeringChannel } from "./live-steering";
import { agentPauseGate } from "./pause";
import { isProviderRefusalMessage } from "./replay-policy";
import { type AgentRunCoverage, type AgentRunSummary, ToolCallBlockedError } from "./run-collector";
import { SpeculativeOperationCoordinator } from "./speculative-execution";
import {
	type AgentTelemetry,
	failChatSpan,
	finishChatSpan,
	finishExecuteToolSpan,
	finishInvokeAgentSpan,
	fireOnRunEnd,
	OmpGenAIAttr,
	recordSkippedTool,
	resolveTelemetry,
	runInActiveSpan,
	type Span,
	startChatSpan,
	startExecuteToolSpan,
	startInvokeAgentSpan,
} from "./telemetry";
import { validateAgentToolArguments } from "./tool-arguments";
import {
	createAdditionalContextMessage,
	isNonBlankContext,
	joinAdditionalContext,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
	transformToolResultMessage,
} from "./tool-context";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentOperationOwner,
	AgentPreModelCallResult,
	AgentRunRefusal,
	AgentTool,
	AgentToolArgStream,
	AgentToolCall,
	AgentToolResult,
	AgentTurnEndContext,
	AsideMessage,
	AsideThunk,
	BeforeToolCallResult,
	CommittableAsideMessage,
	EarlierToolCall,
	SoftToolRequirement,
	SteeringInterruptSource,
	SteeringQueueState,
	StreamFn,
	ToolApprovalDecision,
} from "./types";
import { ASIDE_MESSAGE_COMMIT, ASIDE_MESSAGE_DISCARD, isSoftToolRequirement } from "./types";

/**
 * What one call does, as later calls of its batch see it ({@link EarlierToolCall.effect}): the tool's declared
 * effect, else its approval tier asked with the call's arguments and no context, else `exec`. A throwing approval
 * counts as `write`, which every later call waits for, rather than taking down the whole batch. An unknown tool
 * runs nothing: `read`.
 */
export function resolveToolEffect(
	tool: AgentTool<any, any, any> | undefined,
	args: Record<string, unknown>,
): ToolEffect {
	if (!tool) return "read";
	if (tool.effect) return tool.effect;
	const approval = tool.approval;
	let decision: ToolApprovalDecision | undefined;
	try {
		decision = typeof approval === "function" ? approval(args, undefined, { prompts: false }) : approval;
	} catch {
		return "write";
	}
	return typeof decision === "string" ? decision : (decision?.tier ?? "exec");
}

async function waitForProcessPause(config: AgentLoopConfig, signal?: AbortSignal): Promise<void> {
	try {
		while (agentPauseGate.paused && !signal?.aborted) {
			config.onPauseChange?.(true);
			await agentPauseGate.waitUntilResumed(signal);
		}
	} finally {
		config.onPauseChange?.(false);
	}
}
/** Stop-details marker for a provider error after assistant content/tool args already streamed. */
export const STREAM_INTERRUPTED_AFTER_CONTENT_STOP_DETAIL = "stream_interrupted_after_content";

/** Sentinel returned by the abort race in `streamAssistantResponse`. */
const ABORTED: unique symbol = Symbol("agent-loop-aborted");

// The `Agent`'s own loop options, kept off the exported `AgentLoopConfig`; `agent.ts` sets each under the same
// registered symbol.
/**
 * Called synchronously when a request is accepted: its provider stream starts (its first `start` event), or, with no
 * start, the loop takes a provider reply that is no error or abort as its answer, once no re-sample can replace it and
 * before it records it. It gets the input the run wrote since the last acceptance: earlier requests' input, which this
 * request sends again in its context, then its own. A request whose reply is re-sampled before its stream starts is
 * not accepted, and the re-sample carries its input; one that a gate, a failure, an error, a refusal or an abort ends
 * before it is accepted never calls it, also when its start or reply arrives after that abort or refusal.
 */
const INPUT_SENT: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-input-sent");
/**
 * The run's refusal authority. Each model call of the run shares it as its own refusal record: a refusal the run
 * accepts from any channel (a live claim's dequeue or preparation, a queue or model-call hook, a send's admission) ends
 * the active call before any later result of that call is projected, and the loop reads it before each later dequeue,
 * preparation and abort-before-model ending. Without it, the loop creates a shared run record that reports to
 * `onDispatchRefusal`.
 */
const RUN_REFUSAL: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-run-refusal");
/**
 * Called when the provider accepts taken live steering into the response being streamed: it reached the model. A call
 * that then ends refused ends without projecting anything else of its response, but the steering it accepted before
 * the refusal was delivered, and its owner records it.
 */
const LIVE_STEERING_ACCEPTED: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-steering-accepted");
/**
 * Called when a live claim hands taken steering to the provider for the response being streamed, before the provider
 * accepts or declines it: from here until a decline the provider may deliver it, so nothing can take it back.
 */
const LIVE_STEERING_WRITTEN: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-steering-written");
/**
 * Called when the provider declines live steering a claim handed it: it did not reach the model, so it is no longer
 * written.
 */
const LIVE_STEERING_DECLINED: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-steering-declined");
/**
 * Whether a withdrawal took the message back from this run. Such input is never written: each written seam (a request
 * handed to the stream function, a live claim handed to the provider) drops it.
 */
const WITHDRAWN_INPUT: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-withdrawn-input");
/** Dequeues steering for a live frame of the response being streamed, in place of `getSteeringMessages`. */
const LIVE_TAKE: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-take");
/**
 * The held input the run's next request carries for live steering: what a live frame's explicit item deferred, behind
 * the steering that request continues from; or, given the live input the provider declined and that request sends,
 * what its explicit items carry, behind them. Never a live frame itself.
 */
const LIVE_CARRY: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-carry");

function loopOption<T>(config: AgentLoopConfig, key: symbol): T | undefined {
	return key in config ? ((config as unknown as Record<symbol, unknown>)[key] as T) : undefined;
}

function reportInputSent(config: AgentLoopConfig, messages: readonly AgentMessage[]): void {
	loopOption<(messages: readonly AgentMessage[]) => void>(config, INPUT_SENT)?.(messages);
}

/**
 * Cap on consecutive re-samples triggered by a non-terminal stop
 * (`stopDetails.type === "pause_turn"`) without an intervening tool call. Each
 * continuation is a full model request, so a backend that never stops pausing
 * must not spin the loop forever. Resets whenever a turn carries tool calls.
 */
const MAX_PAUSED_TURN_CONTINUATIONS = 8;

/**
 * Cap on consecutive forced escalations for a single soft tool requirement.
 * A forced `toolChoice` guarantees the call, so this is purely defensive: if a
 * model somehow never satisfies the requirement, give up forcing rather than
 * spin the loop. Reset whenever the requirement id changes or clears.
 */
const MAX_SOFT_TOOL_ESCALATIONS = 3;

/**
 * The loop ended the turn itself, not a provider: the model kept missing a soft
 * tool requirement. `Agent` marks the turn's error message `errorFromAgentLoop`
 * so recovery does not report it as a failed request.
 */
export class AgentLoopError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AgentLoopError";
	}
}

/**
 * Whether a hard `toolChoice` for a turn conflicts with a pending soft tool
 * requirement — i.e. forbids tools (`"none"`) or forces a *different* specific
 * tool. `"auto"`/`"required"`/`"any"` and a same-tool force still let the model
 * satisfy the requirement, so they do not conflict and the soft gate stays active.
 */
function hardToolChoiceBlocks(choice: ToolChoice | undefined, requiredTool: string): boolean {
	if (choice === undefined) return false;
	if (typeof choice === "string") return choice === "none";
	if (choice.type === "computer") return requiredTool !== "computer";
	const name = choice.type === "tool" ? choice.name : "function" in choice ? choice.function.name : choice.name;
	return name !== requiredTool;
}

/**
 * Cadence (ms) for polling queued steering while an `interruptible` tool is in
 * flight, so a steer cuts the wait short instead of sitting idle until the
 * tool's own window elapses. A cheap synchronous queue check; latency-bounded
 * at one tick.
 */
/**
 * Abort reason for a turn-wide interruption where only some tool calls caused
 * the abort and sibling placeholders need neutral messages.
 */
export interface ToolScopedAbortReason {
	readonly kind: "tool-scoped-abort";
	readonly message: string;
	readonly toolCallMessages: Record<string, string>;
	readonly defaultToolCallMessage: string;
}

/** Creates an abort reason that labels matching tool calls separately from siblings. */
export function createToolScopedAbortReason(
	message: string,
	toolCallMessages: Record<string, string>,
	defaultToolCallMessage: string,
): ToolScopedAbortReason {
	return { kind: "tool-scoped-abort", message, toolCallMessages, defaultToolCallMessage };
}

/**
 * Marks an abort raised by a completed post-tool hook as terminal for the
 * current run. External/user aborts still synthesize an aborted assistant
 * boundary; this reason stops after persisting the completed tool batch.
 */
export const TERMINAL_TOOL_RESULT_ABORT_REASON = Symbol.for("pi-agent-core.terminal-tool-result");

/**
 * Abort reason carried by an interruptible tool's signal when queued steering,
 * a peer IRC, or a background completion cut it short. Lets a wait tell the
 * designed wake path apart from an external/user abort of the run.
 */
export const TOOL_INTERRUPT_ABORT_REASON = Symbol.for("pi-agent-core.tool-interrupt");

const STEERING_INTERRUPT_POLL_MS = 250;

class HarmonyLeakInterruption extends Error {
	constructor(
		readonly detection: HarmonyDetection,
		readonly removed: string,
		readonly recovered?: HarmonyRecoveredToolCall,
	) {
		super(`Detected GPT-5 Harmony protocol leakage (${signalListLabel(detection.signals)})`);
		this.name = "HarmonyLeakInterruption";
	}
}

/** Thrown at a request's written seam when it carries input a withdrawal took back; nothing was sent. */
class WithdrawnInputInterruption extends Error {
	constructor() {
		super("The request carries withdrawn input");
		this.name = "WithdrawnInputInterruption";
	}
}
export function resolveOwnedDialectFromEnv(value: string | undefined): Dialect | undefined {
	switch (value) {
		case "1":
		case "true":
			return "glm";
		case "glm":
		case "hermes":
		case "kimi":
		case "xml":
		case "anthropic":
		case "deepseek":
		case "harmony":
		case "qwen3":
		case "gemini":
		case "gemma":
		case "minimax":
			return value;
		default:
			return undefined;
	}
}

type AssistantContentBlock = AssistantMessage["content"][number];
type AssistantToolCallBlock = Extract<AssistantContentBlock, { type: "toolCall" }>;

function snapshotComputerSafetyChecks(value: unknown): ComputerSafetyCheck[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const checks: ComputerSafetyCheck[] = [];
	for (const raw of value) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const check = raw as Record<string, unknown>;
		if (typeof check.id !== "string" || check.id.length === 0) return undefined;
		if (check.code !== undefined && check.code !== null && typeof check.code !== "string") return undefined;
		if (check.message !== undefined && check.message !== null && typeof check.message !== "string") return undefined;
		checks.push({
			id: check.id,
			...(check.code !== undefined ? { code: check.code as string | null } : {}),
			...(check.message !== undefined ? { message: check.message as string | null } : {}),
		});
	}
	return checks;
}

function isFiniteCoordinate(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function hasValidComputerKeys(value: unknown, optional: boolean): boolean {
	return (
		(optional && value === undefined) ||
		value === null ||
		(Array.isArray(value) && value.every(key => typeof key === "string"))
	);
}

function snapshotComputerAction(value: unknown): ComputerAction | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const action = value as Record<string, unknown>;
	switch (action.type) {
		case "click":
			if (
				!(["left", "right", "wheel", "back", "forward"] as unknown[]).includes(action.button) ||
				!isFiniteCoordinate(action.x) ||
				!isFiniteCoordinate(action.y) ||
				!hasValidComputerKeys(action.keys, true)
			)
				return undefined;
			break;
		case "double_click":
			if (
				!isFiniteCoordinate(action.x) ||
				!isFiniteCoordinate(action.y) ||
				!hasValidComputerKeys(action.keys, false)
			)
				return undefined;
			break;
		case "drag":
			if (
				!Array.isArray(action.path) ||
				!action.path.every(
					point =>
						point &&
						typeof point === "object" &&
						isFiniteCoordinate((point as Record<string, unknown>).x) &&
						isFiniteCoordinate((point as Record<string, unknown>).y),
				) ||
				!hasValidComputerKeys(action.keys, true)
			)
				return undefined;
			break;
		case "keypress":
			if (!Array.isArray(action.keys) || !action.keys.every(key => typeof key === "string")) return undefined;
			break;
		case "move":
			if (!isFiniteCoordinate(action.x) || !isFiniteCoordinate(action.y) || !hasValidComputerKeys(action.keys, true))
				return undefined;
			break;
		case "screenshot":
		case "wait":
			break;
		case "scroll":
			if (
				!isFiniteCoordinate(action.x) ||
				!isFiniteCoordinate(action.y) ||
				!isFiniteCoordinate(action.scroll_x) ||
				!isFiniteCoordinate(action.scroll_y) ||
				!hasValidComputerKeys(action.keys, true)
			)
				return undefined;
			break;
		case "type":
			if (typeof action.text !== "string") return undefined;
			break;
		default:
			return undefined;
	}
	return structuredCloneJSON(action) as ComputerAction;
}

function snapshotToolCallProviderMetadata(value: unknown): ToolCallProviderMetadata | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const metadata = value as Record<string, unknown>;
	if (typeof metadata.providerItemId !== "string" || metadata.providerItemId.length === 0) return undefined;
	if (metadata.type === "video_metadata") {
		if (metadata.execution !== "client" && metadata.execution !== "server") return undefined;
		return {
			type: "video_metadata",
			providerItemId: metadata.providerItemId,
			execution: metadata.execution,
			...(typeof metadata.videoId === "string" ? { videoId: metadata.videoId } : {}),
			...(typeof metadata.fileId === "string" ? { fileId: metadata.fileId } : {}),
		};
	}
	if (metadata.type === "video_read") {
		if (metadata.execution !== "client" && metadata.execution !== "server") return undefined;
		if (typeof metadata.startSeconds !== "number" || typeof metadata.endSeconds !== "number") return undefined;
		if (
			!Array.isArray(metadata.modalities) ||
			!metadata.modalities.every(mode => mode === "frames" || mode === "audio")
		) {
			return undefined;
		}
		return {
			type: "video_read",
			providerItemId: metadata.providerItemId,
			execution: metadata.execution,
			...(typeof metadata.videoId === "string" ? { videoId: metadata.videoId } : {}),
			...(typeof metadata.fileId === "string" ? { fileId: metadata.fileId } : {}),
			startSeconds: metadata.startSeconds,
			endSeconds: metadata.endSeconds,
			modalities: [...metadata.modalities],
			...(metadata.frames !== undefined
				? { frames: cloneJsonTree(metadata.frames) as VideoReadFrameOptions | null }
				: {}),
			...(typeof metadata.compression === "number" || metadata.compression === null
				? { compression: metadata.compression }
				: {}),
		};
	}
	if (metadata.type !== "computer") return undefined;
	if (!Array.isArray(metadata.actions) || metadata.actions.length === 0) return undefined;
	const actions = metadata.actions.map(snapshotComputerAction);
	if (actions.some(action => action === undefined)) return undefined;
	const pendingSafetyChecks = snapshotComputerSafetyChecks(metadata.pendingSafetyChecks);
	if (!pendingSafetyChecks) return undefined;
	return {
		type: "computer",
		providerItemId: metadata.providerItemId,
		actions: actions as ComputerAction[],
		pendingSafetyChecks,
	};
}

function snapshotToolResultProviderMetadata(value: unknown): {
	metadata?: ToolResultProviderMetadata;
	malformed: boolean;
} {
	if (value === undefined) return { malformed: false };
	if (!value || typeof value !== "object" || Array.isArray(value)) return { malformed: true };
	const metadata = value as Record<string, unknown>;
	if (metadata.type === "video_metadata") {
		if (metadata.execution !== "client" && metadata.execution !== "server") return { malformed: true };
		if (typeof metadata.output === "string") {
			return {
				malformed: false,
				metadata: { type: "video_metadata", execution: metadata.execution, output: metadata.output },
			};
		}
		if (!metadata.output || typeof metadata.output !== "object" || Array.isArray(metadata.output)) {
			return { malformed: true };
		}
		const out = metadata.output as Record<string, unknown>;
		if (
			typeof out.duration_seconds !== "number" ||
			typeof out.width !== "number" ||
			typeof out.height !== "number" ||
			typeof out.has_audio !== "boolean"
		) {
			return { malformed: true };
		}
		const metaOutput: VideoMetadataWireOutput = {
			duration_seconds: out.duration_seconds,
			width: out.width,
			height: out.height,
			has_audio: out.has_audio,
			...(typeof out.source_fps === "number" || out.source_fps === null ? { source_fps: out.source_fps } : {}),
		};
		return {
			malformed: false,
			metadata: {
				type: "video_metadata",
				execution: metadata.execution,
				output: metaOutput,
			},
		};
	}
	if (metadata.type === "video_read") {
		if (metadata.execution !== "client" && metadata.execution !== "server") return { malformed: true };
		if (typeof metadata.output === "string") {
			return {
				malformed: false,
				metadata: { type: "video_read", execution: metadata.execution, output: metadata.output },
			};
		}
		if (!metadata.output || typeof metadata.output !== "object" || Array.isArray(metadata.output)) {
			return { malformed: true };
		}
		return {
			malformed: false,
			metadata: {
				type: "video_read",
				execution: metadata.execution,
				output: cloneJsonTree(metadata.output) as VideoReadMediaWireOutput,
			},
		};
	}
	if (
		metadata.type !== "computer" ||
		!metadata.screenshot ||
		typeof metadata.screenshot !== "object" ||
		Array.isArray(metadata.screenshot)
	) {
		return { malformed: true };
	}
	const screenshot = metadata.screenshot as Record<string, unknown>;
	const hasImageUrl = Object.hasOwn(screenshot, "image_url");
	const hasFileId = Object.hasOwn(screenshot, "file_id");
	if (screenshot.type !== "computer_screenshot" || hasImageUrl === hasFileId) return { malformed: true };
	if (hasImageUrl && (typeof screenshot.image_url !== "string" || screenshot.image_url.length === 0))
		return { malformed: true };
	if (hasFileId && (typeof screenshot.file_id !== "string" || screenshot.file_id.length === 0))
		return { malformed: true };
	const acknowledgedSafetyChecks = snapshotComputerSafetyChecks(metadata.acknowledgedSafetyChecks);
	if (!acknowledgedSafetyChecks) return { malformed: true };
	return {
		malformed: false,
		metadata: {
			type: "computer",
			screenshot: hasImageUrl
				? { type: "computer_screenshot", image_url: screenshot.image_url as string }
				: { type: "computer_screenshot", file_id: screenshot.file_id as string },
			acknowledgedSafetyChecks,
		},
	};
}

function snapshotAssistantContentBlock(block: AssistantContentBlock): AssistantContentBlock {
	switch (block.type) {
		case "text":
		case "image":
			return { ...block };
		case "thinking":
			return { ...block };
		case "redactedThinking":
			return { ...block };
		case "anthropicServerTool":
			return { ...block, block: cloneJsonTree(block.block) };
		case "fallback":
			return { ...block, from: { ...block.from }, to: { ...block.to } };
		case "toolCall": {
			const snap = {
				...block,
				// Providers mutate streaming arguments in place (owned-stream, GLM)
				// as well as replacing them, so containers are always copied; the
				// strings inside are immutable and shared, keeping the per-delta
				// cost independent of the argument payload size.
				arguments: cloneJsonTree(block.arguments),
				providerMetadata: snapshotToolCallProviderMetadata(block.providerMetadata),
			};
			// Object spread copies enumerable symbols in Bun, but the Cursor
			// exec-resolved marker is load-bearing for skip-on-dispatch — copy
			// it explicitly so a projector/snapshot path cannot drop it.
			copyCursorExecResolved(snap, block);
			return snap;
		}
	}
}

function snapshotAssistantMessage(message: AssistantMessage): AssistantMessage {
	return {
		...message,
		content: message.content.map(snapshotAssistantContentBlock),
		usage: {
			...message.usage,
			cost: { ...message.usage.cost },
		},
		disabledFeatures: message.disabledFeatures ? [...message.disabledFeatures] : undefined,
		toolCallAbortMessages: message.toolCallAbortMessages ? { ...message.toolCallAbortMessages } : undefined,
	};
}

/**
 * Incremental variant of `snapshotAssistantMessage` for per-delta
 * `message_update` events.
 *
 * The stream contract guarantees that every content-block mutation a provider
 * makes is paired with an event carrying that block's `contentIndex` (every
 * provider mutates then pushes), and that `output.content` is append-only
 * within a turn. A fresh snapshot therefore only needs to re-clone:
 *
 * - the block the current event targets (`changedIndex`),
 * - blocks still open (started but not ended) — Cursor's edit block merges
 *   `path`/`stream_content` into a live block without an event, so open blocks
 *   are re-cloned on every delta,
 * - blocks appended since the previous snapshot.
 *
 * Every other (finalized) block is carried over from the previous snapshot by
 * reference: finalized blocks are never mutated after their end event, so
 * sharing them is exact and turns the per-delta cost from O(turn content) into
 * O(open blocks) — the difference between quadratic and linear streaming cost
 * on long turns (issue #10605).
 */
function snapshotAssistantMessageIncremental(
	live: AssistantMessage,
	prev: AssistantMessage,
	changedIndex: number,
	openBlocks: ReadonlySet<number>,
): AssistantMessage {
	const liveContent = live.content;
	const prevContent = prev.content;
	const prevLen = prevContent.length;
	// Reference-copy the previous snapshot's block array (native-speed), then
	// patch in fresh clones only where the live state moved: the block this
	// delta targeted, blocks still streaming, and blocks appended since the
	// previous snapshot. Finalized blocks keep their existing snapshot clone.
	const content = prevContent.slice();
	for (let i = prevLen; i < liveContent.length; i++) {
		content.push(snapshotAssistantContentBlock(liveContent[i]!));
	}
	if (changedIndex >= 0 && changedIndex < prevLen && changedIndex < liveContent.length) {
		content[changedIndex] = snapshotAssistantContentBlock(liveContent[changedIndex]!);
	}
	for (const openIndex of openBlocks) {
		if (openIndex !== changedIndex && openIndex >= 0 && openIndex < prevLen && openIndex < liveContent.length) {
			content[openIndex] = snapshotAssistantContentBlock(liveContent[openIndex]!);
		}
	}
	return {
		...live,
		content,
		usage: {
			...live.usage,
			cost: { ...live.usage.cost },
		},
		disabledFeatures: live.disabledFeatures ? [...live.disabledFeatures] : undefined,
		toolCallAbortMessages: live.toolCallAbortMessages ? { ...live.toolCallAbortMessages } : undefined,
	};
}

/**
 * Deep-clone an assistant streaming event so subscribers get an immutable view.
 * Pass `partialSnapshot` when the caller has already snapshotted `event.partial`
 * (the `message_update` push sites alias it as the event's `message`) so the
 * identical partial is not deep-cloned twice per streaming delta.
 */
function snapshotAssistantMessageEvent(
	event: AssistantMessageEvent,
	partialSnapshot?: AssistantMessage,
): AssistantMessageEvent {
	switch (event.type) {
		case "start":
			return { ...event, partial: partialSnapshot ?? snapshotAssistantMessage(event.partial) };
		case "text_start":
		case "text_delta":
		case "text_end":
		case "image_end":
		case "thinking_start":
		case "thinking_delta":
		case "thinking_end":
		case "toolcall_start":
		case "toolcall_delta":
			return { ...event, partial: partialSnapshot ?? snapshotAssistantMessage(event.partial) };
		case "toolcall_end":
			return {
				...event,
				toolCall: snapshotAssistantContentBlock(event.toolCall) as AssistantToolCallBlock,
				partial: partialSnapshot ?? snapshotAssistantMessage(event.partial),
			};
		case "done":
			return { ...event, message: snapshotAssistantMessage(event.message) };
		case "error":
			return { ...event, error: snapshotAssistantMessage(event.error) };
	}
}

/**
 * Normalize a value coming back from `tool.execute()` (or its streaming partial-update callback)
 * into a structurally valid {@link AgentToolResult}.
 *
 * The tool interface is typed, but third-party tools (MCP, extensions, user-authored AgentTools)
 * can violate the contract at runtime. Persisting a malformed result corrupts the session file
 * (missing `content` array → crash on reload). We coerce at the single boundary where untyped
 * results enter the agent loop, so every downstream consumer can rely on the type.
 */
const EMPTY_ERROR_TOOL_RESULT_TEXT = "Tool failed with no output.";

function hasSubstantiveToolResultContent(content: AgentToolResult["content"]): boolean {
	for (const block of content) {
		if (block.type === "image" || block.type === "audio" || block.type === "video") return true;
		if (block.type === "text" && block.text.trim().length > 0) return true;
	}
	return false;
}

function coerceToolResult(raw: unknown): { result: AgentToolResult<unknown>; malformed: boolean } {
	const rawObj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
	const rawContent = rawObj?.content;
	const details = rawObj && "details" in rawObj ? rawObj.details : {};
	const providerMetadataResult = snapshotToolResultProviderMetadata(
		rawObj && "providerMetadata" in rawObj ? rawObj.providerMetadata : undefined,
	);
	const providerMetadata = providerMetadataResult.metadata;
	// Tools may flag a non-throwing failure on the result itself (e.g. an
	// aggregator that catches per-entry errors and synthesizes a combined
	// result). Preserve the flag so agent-loop can surface it on the wire.
	const explicitError = Boolean(rawObj && "isError" in rawObj && rawObj.isError);
	// Tools may flag the result contextually useless (zero matches, elapsed
	// wait) so compaction can elide it once consumed. Errors are never useless.
	const useless = Boolean(rawObj && "useless" in rawObj && rawObj.useless);
	// A poll with nothing to wait for; the loop guard counts it even for exempt tools.
	const noop = Boolean(rawObj && "noop" in rawObj && rawObj.noop);

	if (!Array.isArray(rawContent)) {
		return {
			result: {
				content: [{ type: "text", text: "Tool returned an invalid result: missing content array." }],
				details,
				isError: true,
			},
			malformed: true,
		};
	}

	const content: AgentToolResult["content"] = [];
	let invalidBlocks = 0;
	for (const block of rawContent) {
		if (!block || typeof block !== "object" || !("type" in block)) {
			invalidBlocks++;
			continue;
		}
		if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
			content.push({ type: "text", text: sanitizeText((block as { text: string }).text) });
		} else if (
			block.type === "image" &&
			typeof (block as { data?: unknown }).data === "string" &&
			typeof (block as { mimeType?: unknown }).mimeType === "string"
		) {
			content.push(block as { type: "image"; data: string; mimeType: string });
		} else if (
			block.type === "audio" &&
			typeof (block as { data?: unknown }).data === "string" &&
			typeof (block as { mimeType?: unknown }).mimeType === "string"
		) {
			content.push(block as AudioContent);
		} else if (
			block.type === "video" &&
			typeof (block as { videoId?: unknown }).videoId === "string" &&
			typeof (block as { sourcePath?: unknown }).sourcePath === "string" &&
			typeof (block as { mimeType?: unknown }).mimeType === "string"
		) {
			content.push(block as VideoReferenceContent);
		} else {
			invalidBlocks++;
		}
	}
	if (invalidBlocks > 0) {
		content.push({
			type: "text",
			text: `Tool returned an invalid result: ${invalidBlocks} content block${invalidBlocks === 1 ? "" : "s"} had an unsupported shape.`,
		});
	}
	if (providerMetadataResult.malformed) {
		content.push({
			type: "text",
			text: "Tool returned an invalid result: computer providerMetadata had an unsupported shape.",
		});
	}
	const isError = explicitError || invalidBlocks > 0 || providerMetadataResult.malformed;
	// Anthropic rejects tool_result blocks with is_error: true and empty content.
	if (isError && !hasSubstantiveToolResultContent(content)) {
		content.length = 0;
		content.push({ type: "text", text: EMPTY_ERROR_TOOL_RESULT_TEXT });
	}
	return {
		result: {
			content,
			details,
			providerMetadata,
			...(isError ? { isError: true } : {}),
			...(useless && !isError ? { useless: true } : {}),
			...(noop && !isError ? { noop: true } : {}),
		},
		malformed: invalidBlocks > 0 || providerMetadataResult.malformed,
	};
}

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	(async () => {
		try {
			const newMessages: AgentMessage[] = [...prompts];
			const currentContext: AgentContext = {
				...context,
				messages: [...context.messages, ...prompts],
			};
			for (const prompt of prompts) {
				(prompt as CommittableAsideMessage)[ASIDE_MESSAGE_COMMIT]?.();
			}

			stream.push({ type: "agent_start" });

			await runLoop(currentContext, newMessages, config, signal, stream, streamFn, prompts);
		} catch (err) {
			stream.fail(err);
		}
	})();

	return stream;
}

/** Index of the last message the model sees, or -1; rows kept out of context after it do not change the request tail. */
export function lastContextIndex(messages: readonly AgentMessage[]): number {
	let i = messages.length - 1;
	while (i >= 0 && isExcludedFromContext(messages[i])) i--;
	return i;
}

/** The last message the model sees (see {@link lastContextIndex}). */
export function lastContextMessage(messages: readonly AgentMessage[]): AgentMessage | undefined {
	return messages[lastContextIndex(messages)];
}

/**
 * Trailing assistant message whose runnable tool calls have no results yet.
 *
 * A harness that strips failed/aborted tool results in order to re-execute
 * the calls (e.g. `AgentSession.retry`'s tool replay) leaves the transcript
 * in this shape; {@link agentLoopContinue} resumes it by running those calls
 * before the next model call. Cursor exec-resolved blocks are excluded — the
 * provider already executed those server-side. `length`-truncated turns never
 * qualify: their trailing call arguments may be incomplete.
 */
export function unpairedToolCallTail(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	const tail = messages[messages.length - 1];
	if (tail?.role !== "assistant") return undefined;
	// Mirrors the loop's `runnableStop` rule for fresh turns.
	if (tail.stopReason !== "toolUse" && tail.stopReason !== "stop") return undefined;
	const hasRunnable = tail.content.some(
		c => c.type === "toolCall" && (c as CursorExecResolvedCarrier)[kCursorExecResolved] !== true,
	);
	return hasRunnable ? tail : undefined;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm` — except for an assistant tail with unpaired runnable
 * tool calls (see {@link unpairedToolCallTail}), which resumes by executing
 * those calls first. Any other assistant tail is rejected here; other invalid
 * tails cannot be validated since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant" && !unpairedToolCallTail(context.messages)) {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	(async () => {
		try {
			const newMessages: AgentMessage[] = [];
			const currentContext: AgentContext = { ...context, messages: [...context.messages] };

			const resumeTail = unpairedToolCallTail(currentContext.messages);
			stream.push(
				resumeTail
					? {
							type: "agent_start",
							resumedToolCallIds: resumeTail.content.flatMap(block =>
								block.type === "toolCall" ? [block.id] : [],
							),
						}
					: { type: "agent_start" },
			);

			await runLoop(currentContext, newMessages, config, signal, stream, streamFn);
		} catch (err) {
			stream.fail(err);
		}
	})();

	return stream;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Build the `agent_end` event payload. When telemetry is enabled, snapshots
 * the run collector so consumers receive {@link AgentRunSummary} +
 * {@link AgentRunCoverage} alongside the messages without parsing OTEL spans.
 * When telemetry is unset, returns the bare event for backwards compatibility.
 */
function buildAgentEndEvent(
	messages: AgentMessage[],
	telemetry: AgentTelemetry | undefined,
	stepCount: number,
): Extract<AgentEvent, { type: "agent_end" }> {
	if (!telemetry) return { type: "agent_end", messages };
	const snapshot = telemetry.collector.snapshot({ stepCount });
	if (telemetry.collector.markRunEnded()) {
		fireOnRunEnd(telemetry, snapshot.summary, snapshot.coverage);
	}
	return { type: "agent_end", messages, telemetry: snapshot.summary, coverage: snapshot.coverage };
}
/**
 * Push a `turn_end` event and run the awaited per-turn hook when the run is
 * still healthy. The hook is skipped for externally aborted or errored turns so
 * a user interrupt does not hang on a background backlog wait.
 *
 * A {@link TERMINAL_TOOL_RESULT_ABORT_REASON} abort is the exception: it is a
 * graceful yield (e.g. a subagent's final `yield` tool), not a user interrupt.
 * The completed tool batch is persisted and the turn must still reach
 * `onTurnEnd` so per-turn bookkeeping — notably advisor review of the yield
 * delta (#9505) — runs exactly as it does for a plain end-of-turn message. The
 * hook receives no signal in that case so downstream waits (advisor catch-up)
 * behave identically to a normal final turn instead of short-circuiting on the
 * spent abort.
 */
async function emitTurnEnd(
	stream: EventStream<AgentEvent, AgentMessage[]>,
	currentContext: AgentContext,
	message: AgentMessage,
	toolResults: ToolResultMessage[],
	config: AgentLoopConfig,
	owner: AgentOperationOwner,
	signal?: AbortSignal,
	context?: Omit<AgentTurnEndContext, "message" | "toolResults" | "canStart">,
	runHookOnAbortedMessage = false,
): Promise<void> {
	owner.complete();
	stream.push({ type: "turn_end", message, toolResults });
	config.onTurnEndEmitted?.();
	owner.complete();
	const terminalYield = signal?.reason === TERMINAL_TOOL_RESULT_ABORT_REASON;
	const isAbortedOrError =
		message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error");
	if ((signal?.aborted && !terminalYield) || (isAbortedOrError && !runHookOnAbortedMessage)) return;
	await config.onTurnEnd?.(currentContext.messages, terminalYield ? undefined : signal, {
		message,
		toolResults,
		additionalMessages: [],
		willContinue: false,
		continuesTurn: false,
		...context,
		canStart: owner.canStart,
	});
	owner.complete();
}

function createGateStopMessage(model: Model, reason: string | undefined): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		errorMessage: reason ?? "Stopped before model call",
		timestamp: Date.now(),
	};
}

/**
 * Detailed-result handle returned by {@link agentLoopDetailed}. Adds the
 * run-level telemetry/coverage rollup to the existing `AgentMessage[]`
 * payload without changing the resolved type of `stream.result()`.
 */
export interface AgentLoopDetailedResult {
	readonly messages: AgentMessage[];
	readonly telemetry: AgentRunSummary | undefined;
	readonly coverage: AgentRunCoverage | undefined;
}

/**
 * Convenience wrapper over {@link agentLoop} that exposes the run-level
 * summary + coverage alongside the messages. The returned `stream` is the
 * same `EventStream` callers already consume; `detailed()` awaits the
 * stream's `agent_end` event and returns the additive fields.
 *
 * Existing `stream.result()` semantics are preserved — it still resolves to
 * `AgentMessage[]`. Use {@link agentLoopDetailed} when you need the rollup;
 * use {@link agentLoop} when you do not.
 */
export function agentLoopDetailed(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): {
	readonly stream: EventStream<AgentEvent, AgentMessage[]>;
	readonly detailed: () => Promise<AgentLoopDetailedResult>;
} {
	const capture = createDetailedCapture(config);
	const stream = agentLoop(prompts, context, capture.config, signal, streamFn);
	return { stream, detailed: () => capture.detailed(stream) };
}

/**
 * Like {@link agentLoopDetailed} but built on top of
 * {@link agentLoopContinue}.
 */
export function agentLoopContinueDetailed(
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): {
	readonly stream: EventStream<AgentEvent, AgentMessage[]>;
	readonly detailed: () => Promise<AgentLoopDetailedResult>;
} {
	const capture = createDetailedCapture(config);
	const stream = agentLoopContinue(context, capture.config, signal, streamFn);
	return { stream, detailed: () => capture.detailed(stream) };
}

/**
 * Wire an `onRunEnd` telemetry hook onto `config` so the detailed helper can
 * capture the run summary without consuming the event stream. Preserves any
 * existing `onRunEnd` the caller had set.
 */
function createDetailedCapture(config: AgentLoopConfig): {
	readonly config: AgentLoopConfig;
	readonly detailed: (stream: EventStream<AgentEvent, AgentMessage[]>) => Promise<AgentLoopDetailedResult>;
} {
	let captured: { summary: AgentRunSummary; coverage: AgentRunCoverage } | undefined;
	const userHook = config.telemetry?.onRunEnd;
	const wired: AgentLoopConfig = {
		...config,
		telemetry: {
			...config.telemetry,
			onRunEnd: (summary, coverage) => {
				captured = { summary, coverage };
				userHook?.(summary, coverage);
			},
		},
	};
	return {
		config: wired,
		detailed: async stream => {
			const messages = await stream.result();
			return {
				messages,
				telemetry: captured?.summary,
				coverage: captured?.coverage,
			};
		},
	};
}

export function normalizeMessagesForProvider(
	messages: Context["messages"],
	model: AgentLoopConfig["model"],
): Context["messages"] {
	// The anthropic and ollama transports apply `stripThinkingHistory` with their
	// own turn-shape rules; chat completions has no wire-level handling, so the
	// history is stripped here.
	const compat = model.api === "openai-completions" ? model.compat : undefined;
	if (!compat || !("stripThinkingHistory" in compat) || compat.stripThinkingHistory !== true) {
		return messages;
	}

	let hasThinking = false;
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type === "thinking") {
				hasThinking = true;
				break;
			}
		}
		if (hasThinking) break;
	}
	if (!hasThinking) return messages;

	return messages.map(message => {
		if (message.role !== "assistant" || !Array.isArray(message.content)) {
			return message;
		}
		const filtered = message.content.filter(block => block.type !== "thinking");
		return filtered.length === message.content.length ? message : { ...message, content: filtered };
	});
}

/** Schema description of the injected `i` field when neither `PI_INTENT_DESC` nor the caller sets one. */
const DEFAULT_INTENT_FIELD_DESCRIPTION = "concise intent";
const INTENT_SCHEMA_UNION_KEYS = ["anyOf", "oneOf"] as const;

// Memoize injection per input schema identity: normalizeTools runs on every
// model call and injectIntentIntoSchema mints a fresh root object each time,
// which defeats the stamp-keyed schema memos downstream (toolWireSchema,
// stripSchemaDescriptions, tryEnforceStrictSchema each deep-clone + re-walk
// the whole catalog per request). The injected object is shared across
// requests — the same profile as the intent-off path, where parameters IS the
// shared memoized wire schema (see schema-immutability.test.ts). One stamp
// key per (mode, description) variant, "" keying the bare one: agents in one
// process may describe `i` differently over the same shared tool schemas.
const INTENT_STAMPS = { require: new Map<string, symbol>(), optional: new Map<string, symbol>() } as const;

function memoizedInjectIntentIntoSchema(
	schema: Record<string, unknown>,
	mode: "require" | "optional",
	description: string | undefined,
): unknown {
	const stamps = INTENT_STAMPS[mode];
	const variant = description ?? "";
	let key = stamps.get(variant);
	if (!key) {
		key = Symbol(`intent:${mode}`);
		stamps.set(variant, key);
	}
	return stamp(schema, key, host => injectIntentIntoSchema(host, mode, description));
}

/** `schema` with the `i` field first (and required in `require` mode); `description` unset injects it bare. */
function injectIntentIntoSchema(
	schema: unknown,
	mode: "require" | "optional",
	description: string | undefined,
): unknown {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
	const schemaRecord = schema as Record<string, unknown>;
	const propertiesValue = schemaRecord.properties;
	const hasOwnProperties =
		propertiesValue !== null && typeof propertiesValue === "object" && !Array.isArray(propertiesValue);

	// Pure union root (anyOf/oneOf with no own properties): push `i` into each
	// alternative branch so each closed shape keeps `additionalProperties: false`
	// honest with intent tracing. Adding a sibling root `properties: { i }` /
	// `required: [i]` would force every input to satisfy both root *and* a
	// branch, leaving no satisfiable shape because each branch's
	// `additionalProperties: false` rejects every other field — and OpenAI
	// strict sanitization later promotes that sibling to a closed root
	// `type: "object"` that rejects every non-`i` key outright. allOf is not
	// alternation (its members are sub-constraints), so we don't recurse into it.
	if (!hasOwnProperties) {
		for (const key of INTENT_SCHEMA_UNION_KEYS) {
			const variants = schemaRecord[key];
			if (!Array.isArray(variants)) continue;
			return {
				...schemaRecord,
				[key]: variants.map(variant => injectIntentIntoSchema(variant, mode, description)),
			};
		}
	}

	const properties = hasOwnProperties ? (propertiesValue as Record<string, unknown>) : {};
	const requiredValue = schemaRecord.required;
	const required = Array.isArray(requiredValue)
		? requiredValue.filter((item): item is string => typeof item === "string")
		: [];
	if (INTENT_FIELD in properties) {
		const { [INTENT_FIELD]: intentProp, ...rest } = properties;
		const needsReorder = Object.keys(properties)[0] !== INTENT_FIELD;
		const needsRequired = mode === "require" && !required.includes(INTENT_FIELD);
		if (!needsReorder && !needsRequired) return schema;
		return {
			...schemaRecord,
			...(needsReorder ? { properties: { [INTENT_FIELD]: intentProp, ...rest } } : {}),
			...(needsRequired ? { required: [...required, INTENT_FIELD] } : {}),
		};
	}
	return {
		...schemaRecord,
		properties: {
			[INTENT_FIELD]: description === undefined ? { type: "string" } : { type: "string", description },
			...properties,
		},
		...(mode === "require" ? { required: [...required, INTENT_FIELD] } : {}),
	};
}

export interface NormalizeToolsOptions {
	/** Inject the `i` intent field into tool schemas (subject to `PI_NO_INTENT`). */
	injectIntent: boolean;
	/** Schema description of the injected `i` field; `PI_INTENT_DESC` overrides it. Default `concise intent`. */
	intentDescription?: string;
	/** Strip descriptions from the wire specs when the catalog rides in the system prompt. */
	pruneDescriptions?: boolean;
	/** Keep provider-native `video_read` tools only when the active model supports them. */
	supportsVideoRead?: boolean;
}

export function normalizeTools(tools: AgentContext["tools"], options: NormalizeToolsOptions): Context["tools"] {
	const pruneDescriptions = options.pruneDescriptions === true;
	const injectIntent = options.injectIntent && Bun.env.PI_NO_INTENT !== "1";
	const intentDescription = Bun.env.PI_INTENT_DESC || options.intentDescription || DEFAULT_INTENT_FIELD_DESCRIPTION;
	const visibleTools =
		options.supportsVideoRead === true ? tools : tools?.filter(t => t.native?.type !== "video_read");
	return visibleTools?.map(t => {
		const intentMode = resolveIntentMode(t.intent);
		const doInjectIntent =
			injectIntent && intentMode !== "omit" && !schemaDefinesProperty(toolWireSchema(t), INTENT_FIELD);
		// When the full catalog is rendered into the system prompt, ship the tool
		// specs without their descriptions (top-level + nested schema annotations)
		// so they are not duplicated on the wire. Strip the STABLE wire schema (the
		// memoized `stripSchemaDescriptions` result is reused across requests), then
		// re-inject `i` (without its hint, which an unset description omits) so
		// intent tracing keeps the field while no descriptions ride the wire.
		if (pruneDescriptions) {
			const stripped = stripSchemaDescriptions(toolWireSchema(t));
			const parameters = (
				doInjectIntent ? memoizedInjectIntentIntoSchema(stripped, intentMode, undefined) : stripped
			) as TSchema;
			return toolSpec(t, parameters, "");
		}
		const wire = toolWireSchema(t);
		const parameters = (
			doInjectIntent ? memoizedInjectIntentIntoSchema(wire, intentMode, intentDescription) : wire
		) as TSchema;
		const description = t.description ?? "";
		const examplesBlock = renderToolExamples({ ...t, parameters }, doInjectIntent ? INTENT_FIELD : undefined);
		const finalDescription = examplesBlock ? `${description}\n\n${examplesBlock}` : description;
		return toolSpec(t, parameters, finalDescription);
	});
}

/**
 * The provider-bound spec of `t`: its {@link Tool} fields and nothing else.
 * Tool instances carry host state (a tool's `session`, renderers, caches) that a
 * spread would copy into the context, where transports serializing it whole
 * (`pi-native`, proxy) ship it with every request.
 */
function toolSpec(t: AgentTool, parameters: TSchema, description: string): Tool {
	const spec: Tool = { name: t.name, description, parameters };
	if (t.strict !== undefined) spec.strict = t.strict;
	if (t.deferLoading !== undefined) spec.deferLoading = t.deferLoading;
	if (t.customFormat !== undefined) spec.customFormat = t.customFormat;
	if (t.customWireName !== undefined) spec.customWireName = t.customWireName;
	if (t.native !== undefined) spec.native = t.native;
	if (t.examples !== undefined) spec.examples = t.examples;
	if (t.editPayload) spec.editPayload = true;
	return spec;
}

function resolveIntentMode(intent: AgentTool["intent"]): "require" | "optional" | "omit" {
	if (typeof intent === "function") return "omit";
	if (intent === "optional" || intent === "omit") return intent;
	return "require";
}

/** Split a traced call's intent (`i`, trimmed, trailing periods dropped) from the arguments its tool reads. */
export function extractIntent(args: Record<string, unknown>): {
	intent?: string;
	strippedArgs: Record<string, unknown>;
} {
	const { [INTENT_FIELD]: intent, ...strippedArgs } = args;
	if (typeof intent !== "string") {
		return { strippedArgs };
	}
	const trimmed = intent
		.trim()
		.replace(/\s*\.+$/, "")
		.trim();
	return { intent: trimmed.length > 0 ? trimmed : undefined, strippedArgs };
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	currentContext: AgentContext,
	newMessages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	streamFn?: StreamFn,
	initialMessages: AgentMessage[] = [],
): Promise<void> {
	const telemetry = resolveTelemetry(config.telemetry, config.sessionId);
	const invokeAgentSpan = startInvokeAgentSpan(telemetry, config.model);
	const stepCounter = { count: 0 };
	let caughtError: unknown;
	try {
		await runInActiveSpan(invokeAgentSpan, () =>
			runLoopBody(
				currentContext,
				newMessages,
				config,
				signal,
				stream,
				telemetry,
				invokeAgentSpan,
				stepCounter,
				initialMessages,
				streamFn,
			),
		);
	} catch (err) {
		caughtError = err;
		throw err;
	} finally {
		finishInvokeAgentSpan(telemetry, invokeAgentSpan, {
			stepCount: stepCounter.count,
			errorObject: caughtError,
		});
	}
}

interface StepCounter {
	count: number;
}

/** Largest setTimeout delay before 32-bit overflow (Node/Bun fire in ~1 ms past this). */
const MAX_TIMER_MS = 2_147_483_647;

function isDeadlineExceeded(deadline: number | undefined): boolean {
	return deadline !== undefined && Date.now() >= deadline;
}

function endAgentStream(
	stream: EventStream<AgentEvent, AgentMessage[]>,
	newMessages: AgentMessage[],
	telemetry: AgentTelemetry | undefined,
	stepCount: number,
	owner: AgentOperationOwner,
): void {
	owner.complete();
	stream.push(buildAgentEndEvent(newMessages, telemetry, stepCount));
	stream.end(newMessages);
}
function emitInputMessages(stream: EventStream<AgentEvent, AgentMessage[]>, messages: readonly AgentMessage[]): void {
	for (const message of messages) {
		stream.push({ type: "message_start", message });
		stream.push({ type: "message_end", message });
	}
}

/**
 * Append passive tool-call context after its results as a developer message.
 * Returns the injected message for turn-end bookkeeping, or undefined when
 * there is nothing to inject. Shared by the normal tool-call path and the
 * resume-tail replay so replayed calls deliver context identically.
 */
function injectExecutionAdditionalContext(
	currentContext: AgentContext,
	newMessages: AgentMessage[],
	stream: EventStream<AgentEvent, AgentMessage[]>,
	additionalContext: string | undefined,
): AgentMessage | undefined {
	if (additionalContext === undefined) return undefined;
	const contextMessage = createAdditionalContextMessage(additionalContext);
	currentContext.messages.push(contextMessage);
	newMessages.push(contextMessage);
	emitInputMessages(stream, [contextMessage]);
	return contextMessage;
}

/** The refusal as an `Error`; one `String()` rejects reads as a refusal that keeps the value, not a generic throw. */
function refusalDiscardError(value: unknown): Error {
	if (value instanceof Error) return value;
	try {
		return new Error(String(value));
	} catch {
		return new Error("Request refused", { cause: value });
	}
}

function refusalTelemetryError(value: unknown): unknown {
	if (value instanceof Error) return value;
	try {
		return errorMessage(value);
	} catch {
		return "Request refused";
	}
}

/**
 * Resolve aside entries at the moment the loop is about to inject them. Each entry
 * is either a ready {@link AgentMessage} or a sync thunk evaluated here so the
 * producer can make the final inject-or-drop decision (return null) against
 * up-to-the-injection state — e.g. dropping late diagnostics a newer edit
 * superseded. Kept sync so it can never stall the loop.
 */
function resolveAsides(entries: AsideMessage[] | undefined, record: DispatchRefusalRecord): AgentMessage[] {
	if (!entries || entries.length === 0) {
		record.throwIfRefused();
		return [];
	}
	const out: AgentMessage[] = [];
	let consumed = 0;
	try {
		for (const entry of entries) {
			record.throwIfRefused();
			consumed++;
			const message = typeof entry === "function" ? entry() : entry;
			if (message) out.push(message);
			record.throwIfRefused();
		}
	} catch (error) {
		const dropped = record.refusal ? refusalDiscardError(record.refusal.error) : toError(error);
		// Ready entries were already produced, even behind a thunk that must not start after refusal; a thunk dropped
		// unbuilt gives the input drained for it back to its producer.
		for (; consumed < entries.length; consumed++) {
			const entry = entries[consumed];
			if (typeof entry !== "function") out.push(entry);
			else giveBackUnbuiltAside(entry, dropped);
		}
		discardAsidesAndThrow(out, record, error);
	}
	return out;
}

function giveBackUnbuiltAside(thunk: AsideThunk, error: Error): void {
	try {
		thunk[ASIDE_MESSAGE_DISCARD]?.(error);
	} catch (giveBackError) {
		logger.error("Aside give-back hook threw", { error: giveBackError });
	}
}

function discardAsides(messages: readonly AgentMessage[], error: Error): void {
	for (const message of messages) {
		try {
			(message as CommittableAsideMessage)[ASIDE_MESSAGE_DISCARD]?.(error);
		} catch (discardError) {
			logger.error("Aside discard hook threw", { error: discardError });
		}
	}
}

function discardAsidesAndThrow(
	messages: readonly AgentMessage[],
	record: DispatchRefusalRecord,
	error: unknown,
): never {
	discardAsides(messages, record.refusal ? refusalDiscardError(record.refusal.error) : toError(error));
	throw record.outcome(error);
}

async function runLoopBody(
	currentContext: AgentContext,
	newMessages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	telemetry: AgentTelemetry | undefined,
	invokeAgentSpan: Span | undefined,
	stepCounter: StepCounter,
	initialMessages: AgentMessage[],
	streamFn?: StreamFn,
): Promise<void> {
	let deadlineTimer: Timer | undefined;
	if (config.deadline !== undefined) {
		const deadline = config.deadline;
		const deadlineAbortController = new AbortController();
		const deadlineReason = new DOMException("Deadline exceeded", "TimeoutError");
		// setTimeout overflows past 2^31-1 ms and fires in ~1 ms, so a valid `--max-time 600h`
		// aborted the first turn at once: wait in bounded slices and recheck the deadline.
		const armDeadline = (): void => {
			const delay = deadline - Date.now();
			if (delay <= 0) deadlineAbortController.abort(deadlineReason);
			else deadlineTimer = setTimeout(armDeadline, Math.min(delay, MAX_TIMER_MS));
		};
		armDeadline();
		signal = signal ? AbortSignal.any([signal, deadlineAbortController.signal]) : deadlineAbortController.signal;
	}
	let runRefusal = loopOption<AgentRunRefusal>(config, RUN_REFUSAL);
	if (!runRefusal) {
		const refused = new AbortController();
		const onRefusal = config.onDispatchRefusal;
		const fallback = createDispatchRefusalRecord(error => {
			refused.abort(error);
			onRefusal?.(error);
		});
		const accept = fallback.refuse;
		fallback.refuse = error => {
			if (owner.canStart()) accept(error);
		};
		runRefusal = Object.assign(fallback, { refusalSignal: refused.signal });
	}
	const record = runRefusal;
	const withdrawn = loopOption<(message: AgentMessage) => boolean>(config, WITHDRAWN_INPUT);
	const operationSignal = signal ? AbortSignal.any([signal, record.refusalSignal]) : record.refusalSignal;
	let active = true;
	// One captured authority governs final outcomes and starts. Already-running ordinary tools keep their own signals.
	const owner: AgentOperationOwner = {
		signal: operationSignal,
		canStart: () => active && !record.refusal && !operationSignal.aborted,
		complete: record.throwIfRefused,
	};

	const softRequirementState = config.softToolRequirementState ?? { escalations: 0 };
	let preserveSoftRequirementState = false;

	let pendingMessages: AgentMessage[] = [];
	// From the run's start or a dequeue of input to the request carrying it: the next request's
	// preparation timing starts there, since that input shows in the transcript only once it opens.
	let deliveryLaps: Laps | undefined = new Laps();
	// The request being prepared; its phases log once it goes out or its turn ends first.
	let preparation: RequestPreparation | undefined;
	// Steering the provider took from the queue during the last response:
	// `liveAccepted` reached the model inside it, `liveDeferred` did not.
	let liveAccepted: AgentMessage[] = [];
	let liveDeferred: AgentMessage[] = [];
	// Input written to requests not accepted yet; undefined once the request being sent is accepted.
	let unreportedInput: AgentMessage[] | undefined;
	const acceptRequest = (): void => {
		// A request an abort or a refusal settled first stays settled: a late acceptance carries and authorizes nothing.
		if (!unreportedInput || signal?.aborted || record.refusal !== undefined) return;
		reportInputSent(config, unreportedInput);
		unreportedInput = undefined;
	};
	const gatePresent = (): boolean => config.hasBeforeModelCall?.() ?? config.beforeModelCall !== undefined;
	const endAbortedBeforeModel = async (messages: AgentMessage[], turnOpen: boolean): Promise<boolean> => {
		// A refusal the run accepted before the cancellation stays its outcome: the turn ends as refused, not here.
		if (!signal?.aborted || !config.isUndeliveredQueuedMessage || record.refusal) return false;
		preparation?.end("aborted", messages.length);
		const undelivered = new Set(messages.filter(message => config.isUndeliveredQueuedMessage?.(message)));
		for (const list of [currentContext.messages, newMessages]) {
			for (let i = list.length - 1; i >= 0; i--) {
				if (undelivered.has(list[i])) list.splice(i, 1);
			}
		}
		if (!turnOpen) stream.push({ type: "turn_start" });
		emitInputMessages(
			stream,
			messages.filter(message => !undelivered.has(message)),
		);
		const aborted = emitAbortedAssistantMessage(null, false, new Set(), currentContext, config, stream, signal);
		newMessages.push(aborted);
		await emitTurnEnd(stream, currentContext, aborted, [], config, owner, signal, { willContinue: false });
		endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
		return true;
	};
	try {
		let messagesToEmit = [...initialMessages];
		if (isDeadlineExceeded(config.deadline)) {
			emitInputMessages(stream, messagesToEmit);
			endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
			return;
		}
		// Check for steering messages at start (user may have typed while waiting).
		// Skip when the run is already externally aborted — dequeuing would strand
		// the messages in a run that is about to die.
		try {
			pendingMessages = signal?.aborted ? [] : (await config.getSteeringMessages?.(signal)) || [];
			deliveryLaps.lap("steeringMs");
		} catch (error) {
			if (signal?.aborted && (await endAbortedBeforeModel(messagesToEmit, false))) return;
			stream.push({ type: "turn_start" });
			emitInputMessages(stream, messagesToEmit);
			record.throwIfRefused();
			throw error;
		}
		let harmonyRetryAttempt = 0;
		let harmonyTruncateResumeCount = 0;
		let pausedTurnContinuations = 0;

		// Soft tool requirement lifecycle (reminder then escalation; see SoftToolRequirement).
		// The host-owned state survives only a gate stop between Agent.prompt calls.
		// Resolved once per logical turn at the fetch site below and reused across
		// Harmony-leak re-samples (which re-enter the same turn) so the consuming
		// getToolChoice is never advanced twice; the flag resets at the message boundary.
		let hostToolChoice: ToolChoice | undefined;
		let softRequiredTool: string | undefined;
		let softSatisfies: SoftToolRequirement["satisfies"];
		let softUnsatisfiedNotice: SoftToolRequirement["unsatisfiedNotice"];
		let directiveResolvedForTurn = false;
		// The reminder this turn's directive injected, and the requirement state before it, so a request a withdrawal
		// leaves with nothing but that reminder stops as if it was never prepared.
		let turnReminders: readonly AgentMessage[] = [];
		let softStateBeforeTurn = { ...softRequirementState };
		let turnOpen = false;
		// A trailing assistant message with unpaired tool calls: the harness
		// stripped the failed/aborted results so this run re-executes the calls
		// (AgentSession.retry's tool replay). Run them before the first model
		// call; the loop then continues normally on the fresh results. Queued
		// steering stays parked until after the batch — injecting a message
		// between the tool_use blocks and their results would break the
		// provider's pairing invariant.
		const resumeTail = unpairedToolCallTail(currentContext.messages);
		if (resumeTail) {
			stream.push({ type: "turn_start" });
			emitInputMessages(stream, messagesToEmit);
			messagesToEmit = [];
			turnOpen = true;
			const executionResult = await executeToolCalls(
				currentContext,
				resumeTail,
				signal,
				stream,
				config,
				owner,
				telemetry,
				invokeAgentSpan,
				[],
			);
			for (const result of executionResult.toolResults) {
				currentContext.messages.push(result);
				newMessages.push(result);
			}
			const resumeContextMessage = injectExecutionAdditionalContext(
				currentContext,
				newMessages,
				stream,
				executionResult.additionalContext,
			);
			await emitTurnEnd(stream, currentContext, resumeTail, executionResult.toolResults, config, owner, signal, {
				willContinue: !isDeadlineExceeded(config.deadline),
				unresolvedToolCallIds: executionResult.unresolvedToolCallIds,
				...(resumeContextMessage ? { additionalMessages: [resumeContextMessage] } : {}),
			});
			turnOpen = false;
			deliveryLaps.lap("resumedToolsMs");
			// A tool hook may mark its completed result as terminal (e.g. subagent
			// yield) — same stop-before-next-model-call rule as the main loop.
			if (signal?.reason === TERMINAL_TOOL_RESULT_ABORT_REASON) {
				endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
				return;
			}
		}

		// Whether the next request answers the context (tool results, a continued turn, a continuation run), not only
		// new input: dropping withdrawn input from it still leaves it something to send.
		let answersContext = initialMessages.length === 0 || resumeTail !== undefined;
		// Outer loop: continues when queued follow-up messages arrive after agent would stop
		while (true) {
			let hasMoreToolCalls = true;

			// Inner loop: process tool calls and steering messages
			while (hasMoreToolCalls || pendingMessages.length > 0) {
				owner.complete();
				if (isDeadlineExceeded(config.deadline)) {
					emitInputMessages(stream, messagesToEmit);
					endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
					return;
				}
				// Park at the turn boundary while the process-wide pause gate is
				// engaged (host /pause). An external abort releases the park so a
				// cancelled run still unwinds while everything else stays frozen.
				if (agentPauseGate.paused) {
					await waitForProcessPause(config, signal);
					owner.complete();
					deliveryLaps?.lap("pausedMs");
				}
				const prep = new RequestPreparation(deliveryLaps);
				deliveryLaps = undefined;
				preparation = prep;

				// Build the provider-bound context before opening the turn. Queue
				// messages are added now but their events remain deferred until
				// provider preparation either succeeds or opens an error turn.
				const turnMessages = messagesToEmit;
				messagesToEmit = [];
				if (pendingMessages.length > 0) {
					for (const message of pendingMessages) {
						currentContext.messages.push(message);
						newMessages.push(message);
						turnMessages.push(message);
						(message as CommittableAsideMessage)[ASIDE_MESSAGE_COMMIT]?.();
					}
					pendingMessages = [];
				}

				let preparedProviderCall: PreparedProviderCall;
				let gateResult: AgentPreModelCallResult;
				const emitTurnInputs = () => {
					emitInputMessages(
						stream,
						signal?.aborted
							? turnMessages.filter(message => !config.isUndeliveredQueuedMessage?.(message))
							: turnMessages,
					);
				};
				try {
					if (config.syncContextBeforeModelCall) {
						await config.syncContextBeforeModelCall(currentContext, signal);
					}
					prep.laps.lap("syncContextMs");
					owner.complete();
					if (signal?.aborted && (await endAbortedBeforeModel(turnMessages, turnOpen))) return;

					if (!directiveResolvedForTurn) {
						softStateBeforeTurn = { ...softRequirementState };
						turnReminders = [];
						const directive = signal?.aborted ? undefined : config.getToolChoice?.();
						const softReq = isSoftToolRequirement(directive) ? directive : undefined;
						hostToolChoice = directive === undefined || isSoftToolRequirement(directive) ? undefined : directive;
						softRequiredTool = softReq?.toolName;
						softSatisfies = softReq?.satisfies;
						softUnsatisfiedNotice = softReq?.unsatisfiedNotice;
						const softRequirementId = softRequirementState.id;
						if (softReq !== undefined) {
							if (softReq.id !== softRequirementId) {
								softRequirementState.id = softReq.id;
								softRequirementState.forcedToolChoice = undefined;
								softRequirementState.escalations = 0;
								for (const reminder of softReq.reminder) {
									currentContext.messages.push(reminder);
									newMessages.push(reminder);
									turnMessages.push(reminder);
								}
								turnReminders = softReq.reminder;
							}
						} else {
							softRequirementState.id = undefined;
							softRequirementState.forcedToolChoice = undefined;
							softRequirementState.escalations = 0;
						}
						directiveResolvedForTurn = true;
					}

					preparedProviderCall = await prepareProviderCall(currentContext, config, signal, prep.laps);
					owner.complete();
					if (signal?.aborted && (await endAbortedBeforeModel(turnMessages, turnOpen))) return;
					preparedProviderCall.liveSteering = openLiveSteering(config, signal, preparedProviderCall);
					gateResult = gatePresent()
						? (await config.beforeModelCall?.(preparedProviderCall.context, signal)) || undefined
						: undefined;
					prep.laps.lap("beforeModelCallMs");
					owner.complete();
				} catch (error) {
					if (signal?.aborted && (await endAbortedBeforeModel(turnMessages, turnOpen))) return;
					prep.end("failed", turnMessages.length);
					if (!turnOpen) {
						stream.push({ type: "turn_start" });
						emitTurnInputs();
						turnOpen = true;
					}
					record.throwIfRefused();
					throw error;
				}
				if (signal?.aborted && (await endAbortedBeforeModel(turnMessages, turnOpen))) return;
				if (gatePresent() && signal?.aborted) {
					gateResult = { stop: true };
				}
				if (gateResult?.stop) {
					prep.end(signal?.aborted ? "aborted" : "stopped", turnMessages.length);
					if (gateResult.reason) {
						logger.debug("Agent loop stopped before the model call", { reason: gateResult.reason });
					}
					if (!turnOpen && !signal?.aborted) {
						try {
							config.onToolChoiceRejected?.();
						} catch (error) {
							stream.push({ type: "turn_start" });
							emitInputMessages(stream, turnMessages);
							turnOpen = true;
							record.throwIfRefused();
							throw error;
						}
					}
					emitInputMessages(stream, turnMessages);
					if (turnOpen) {
						const stopMessage = createGateStopMessage(preparedProviderCall.model, gateResult.reason);
						currentContext.messages.push(stopMessage);
						newMessages.push(stopMessage);
						stream.push({ type: "message_start", message: stopMessage });
						stream.push({ type: "message_end", message: stopMessage });
						await emitTurnEnd(
							stream,
							currentContext,
							stopMessage,
							[],
							config,
							owner,
							signal,
							{ willContinue: false },
							true,
						);
						turnOpen = false;
					}
					preserveSoftRequirementState = !signal?.aborted;
					endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
					return;
				}

				if (!turnOpen) {
					stream.push({ type: "turn_start" });
					turnOpen = true;
				}

				// Stream assistant response
				let recovered: HarmonyRecoveredToolCall | undefined;
				let message: AssistantMessage;
				let inputsEmitted = false;
				// Every call shares the captured run authority, including low-level loops without an Agent host.
				try {
					if (agentPauseGate.paused) await waitForProcessPause(config, signal);
					owner.complete();
					message = await streamAssistantResponse(
						currentContext,
						config,
						signal,
						stream,
						telemetry,
						invokeAgentSpan,
						stepCounter,
						record,
						owner,
						streamFn,
						harmonyRetryAttempt,
						hostToolChoice,
						softRequirementState.forcedToolChoice && allowsForcedToolChoice(preparedProviderCall.model)
							? softRequirementState.forcedToolChoice
							: undefined,
						preparedProviderCall,
						() => {
							if (config.isUndeliveredQueuedMessage) signal?.throwIfAborted();
							if (withdrawn && turnMessages.some(withdrawn)) throw new WithdrawnInputInterruption();
							prep.laps.lap("requestSetupMs");
							prep.end("sent", turnMessages.length);
							emitTurnInputs();
							inputsEmitted = true;
							unreportedInput = [...(unreportedInput ?? []), ...turnMessages];
						},
						message => {
							const finalToolCalls = message.content.filter(
								(content): content is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
									content.type === "toolCall" &&
									(content as CursorExecResolvedCarrier)[kCursorExecResolved] !== true,
							);
							if (
								finalToolCalls.length === 0 ||
								(message.stopReason !== "toolUse" && message.stopReason !== "stop") ||
								isDeadlineExceeded(config.deadline)
							) {
								return false;
							}
							const softGateActive =
								softRequiredTool !== undefined && !hardToolChoiceBlocks(config.toolChoice, softRequiredTool);
							return (
								!softGateActive ||
								finalToolCalls.every(
									toolCall => softSatisfies?.(toolCall) ?? toolCall.name === softRequiredTool,
								)
							);
						},
						acceptRequest,
					);
					harmonyRetryAttempt = 0;
					harmonyTruncateResumeCount = 0;
				} catch (err) {
					if (err instanceof WithdrawnInputInterruption && !signal?.aborted && record.refusal === undefined) {
						for (const list of [currentContext.messages, newMessages, turnMessages]) {
							for (let i = list.length - 1; i >= 0; i--) {
								if (withdrawn?.(list[i])) list.splice(i, 1);
							}
						}
						if (turnMessages.some(message => !turnReminders.includes(message)) || answersContext) {
							// The request is prepared again without it, in the turn already open.
							messagesToEmit = turnMessages;
							hasMoreToolCalls = true;
							continue;
						}
						// Nothing the request was for is left, at most the reminder derived for it: it stops as a gate stop
						// does, as if it was never prepared, so the next request takes its directive and reminder afresh.
						for (const list of [currentContext.messages, newMessages]) {
							for (let i = list.length - 1; i >= 0; i--) {
								if (turnMessages.includes(list[i])) list.splice(i, 1);
							}
						}
						softRequirementState.id = softStateBeforeTurn.id;
						softRequirementState.forcedToolChoice = softStateBeforeTurn.forcedToolChoice;
						softRequirementState.escalations = softStateBeforeTurn.escalations;
						config.onToolChoiceRejected?.();
						prep.end("stopped", 0);
						const stopMessage = createGateStopMessage(
							preparedProviderCall.model,
							"Stopped before model call: its input was withdrawn",
						);
						currentContext.messages.push(stopMessage);
						newMessages.push(stopMessage);
						stream.push({ type: "message_start", message: stopMessage });
						stream.push({ type: "message_end", message: stopMessage });
						await emitTurnEnd(
							stream,
							currentContext,
							stopMessage,
							[],
							config,
							owner,
							signal,
							{ willContinue: false },
							true,
						);
						turnOpen = false;
						preserveSoftRequirementState = true;
						endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
						return;
					}
					if (!inputsEmitted) {
						if (signal?.aborted && (await endAbortedBeforeModel(turnMessages, turnOpen))) return;
						prep.end("failed", turnMessages.length);
						emitTurnInputs();
					}
					// A refused call ended its request: no Harmony retry sends it again, whatever the failure reads as.
					record.throwIfRefused();
					if (!(err instanceof HarmonyLeakInterruption)) throw err;
					if (err.recovered && unreportedInput && signal?.aborted) {
						message = emitAbortedAssistantMessage(null, false, new Set(), currentContext, config, stream, signal);
					} else if (err.recovered) {
						if (harmonyTruncateResumeCount >= 2) {
							await emitHarmonyAudit(config, err, "escalated", harmonyRetryAttempt);
							throw new Error(
								`GPT-5 Harmony leak recurred after truncate-and-resume recovery (${signalListLabel(err.detection.signals)}).`,
							);
						}
						harmonyTruncateResumeCount++;
						recovered = err.recovered;
						message = recovered.message;
						acceptRequest();
						await emitHarmonyAudit(config, err, "truncate_resume", harmonyRetryAttempt);
						owner.complete();
						// A recovered message completes the turn, so the abort-retry counter
						// resets like the normal success path (the truncate-resume counter
						// keeps accumulating for its cross-turn cap).
						harmonyRetryAttempt = 0;
					} else {
						if (harmonyRetryAttempt >= 2) {
							await emitHarmonyAudit(config, err, "escalated", harmonyRetryAttempt);
							throw new Error(
								`GPT-5 Harmony leak persisted after ${harmonyRetryAttempt} retries (${signalListLabel(err.detection.signals)}).`,
							);
						}
						await emitHarmonyAudit(config, err, "abort_retry", harmonyRetryAttempt);
						owner.complete();
						harmonyRetryAttempt++;
						continue;
					}
				} finally {
					const channel = preparedProviderCall.liveSteering;
					if (channel) {
						liveAccepted.push(...channel.accepted);
						// Steering this call's admission refused is no input of the refused request's next boundary: the
						// agent keeps it queued, withheld, for a later explicit request.
						if (!record.refusal) liveDeferred.push(...channel.deferred);
					}
				}
				if (recovered) {
					// Mint/repair ids before any snapshot: the recovered message skipped
					// the streamed prepare (the leak interruption landed first), and the
					// `message_start`/`message_end` copies below are what persistence and
					// every consumer retain. Repairing only at executeToolCalls would
					// leave those copies under a never-materialized id while the result
					// carries the minted one. The later prepare stays idempotent — the
					// repaired mark rides the snapshot (object spread), and the minted
					// ids are already claimed at run scope.
					ensureUniqueToolCallIds(message, toolCallIdsDispatchedUnder(currentContext));
					message = snapshotAssistantMessage(message);
					currentContext.messages.push(message);
					stream.push({ type: "message_start", message: snapshotAssistantMessage(message) });
					stream.push({ type: "message_end", message: snapshotAssistantMessage(message) });
				}
				newMessages.push(message);

				// The escalation choice (if any) applied to the call above; clear it so
				// only the single escalation turn carries the forced choice.
				softRequirementState.forcedToolChoice = undefined;

				// A fresh logical turn re-resolves the directive next iteration; a Harmony
				// retry `continue`s before this line and keeps the cached value.
				directiveResolvedForTurn = false;

				type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
				const answerUnexecuted = (
					toolCall: ToolCallContent,
					reason: "aborted" | "skipped" | "length" | "error",
					errorMessage: string | undefined,
					status: "aborted" | "skipped" | "error",
				): ToolResultMessage => {
					return appendUnexecutedToolResult(
						toolCall,
						stream,
						currentContext,
						config,
						telemetry,
						reason,
						errorMessage,
						status,
						result => newMessages.push(result),
					);
				};

				if (message.stopReason === "error" || message.stopReason === "aborted") {
					// Create placeholder tool results for any tool calls in the aborted message
					// This maintains the tool_use/tool_result pairing that the API requires
					// Cursor exec-resolved blocks already have their toolResult buffered
					// for out-of-band emission; a placeholder aborted result here would
					// pair a duplicate to the same toolCallId (issue #4348 codex review).
					const toolCalls = message.content.filter(
						(c): c is ToolCallContent =>
							c.type === "toolCall" && (c as CursorExecResolvedCarrier)[kCursorExecResolved] !== true,
					);
					// Provider-built aborted messages (stream error events) carry no
					// per-tool labels; derive them from a tool-scoped abort signal so
					// only the matching call is blamed and siblings stay neutral.
					const scopedAbort = toolScopedAbortReason(signal);
					const toolCallAbortMessages =
						message.toolCallAbortMessages ??
						(scopedAbort ? buildToolCallAbortMessages(message, scopedAbort) : undefined);
					const toolResults: ToolResultMessage[] = [];
					for (const toolCall of toolCalls) {
						const errorMessage = toolCallAbortMessages?.[toolCall.id] ?? message.errorMessage;
						const result = answerUnexecuted(
							toolCall,
							message.stopReason,
							errorMessage,
							message.stopReason === "aborted" ? "aborted" : "error",
						);
						toolResults.push(result);
					}
					await emitTurnEnd(stream, currentContext, message, toolResults, config, owner, signal, {
						willContinue: false,
					});
					turnOpen = false;

					endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
					return;
				}

				// Run tools whenever the turn carries tool_use blocks AND was not truncated.
				// `stop_reason` is provider metadata that never goes back on the wire, so it
				// does not gate continuation validity: replaying a tool_use turn with the
				// tool_results appended is accepted whether the turn ended on `tool_use` or
				// `end_turn` (adaptive/interleaved-thinking Opus routinely emits tool calls
				// under `end_turn`; verified against the live Anthropic API). The only
				// continuation hazard is a thinking block carrying a stale/invalid signature,
				// which `transformMessages` already neutralizes — it strips the signature on
				// non-`toolUse` turns and the encoder downgrades the unsigned block to text,
				// which the API accepts. So treat `stop` (end_turn/pause_turn) the same as
				// `toolUse`. `length` (max_tokens) is the one reason we must NOT run: the
				// trailing tool_use may be truncated with incomplete arguments — those calls
				// are abandoned below. (`error`/`aborted` already returned above.)
				// A Cursor exec-channel synthesized `toolCall` block carries
				// `kCursorExecResolved` because Cursor already executed the tool
				// server-side (via the bridge) and buffered the result for
				// out-of-band emission — running it here again would duplicate the
				// same side-effecting call (issue #4348 review by @chatgpt-codex-connector).
				const toolCalls = message.content.filter(
					(c): c is ToolCallContent =>
						c.type === "toolCall" && (c as CursorExecResolvedCarrier)[kCursorExecResolved] !== true,
				);
				const runnableStop = message.stopReason === "toolUse" || message.stopReason === "stop";
				hasMoreToolCalls = runnableStop && toolCalls.length > 0;

				const deadlinePassed = isDeadlineExceeded(config.deadline);
				if (hasMoreToolCalls && deadlinePassed) {
					hasMoreToolCalls = false;
				}

				// A turn is compliant ONLY when it calls the required tool and nothing
				// else — mirroring the forced-tool_choice turn, which can emit only that
				// tool. A required+detour batch is treated as non-compliant so detour
				// tools never run side effects while the requirement is still pending.
				const calledOnlyRequiredTool =
					softRequiredTool !== undefined &&
					toolCalls.length > 0 &&
					toolCalls.every(toolCall => softSatisfies?.(toolCall) ?? toolCall.name === softRequiredTool);
				const softGateActive =
					softRequiredTool !== undefined && !hardToolChoiceBlocks(config.toolChoice, softRequiredTool);
				const softNonCompliant = softGateActive && !calledOnlyRequiredTool;

				const toolResults: ToolResultMessage[] = [];
				const additionalMessages: AgentMessage[] = [];
				let unresolvedToolCallIds: string[] | undefined;
				// Whether the next request is the rest of this turn, not a new one: the forced call of a soft
				// tool requirement, the continuation of a tool call cut at the output limit, a `pause_turn`
				// reply (with or without tool calls that ran), or the nudge after a tool call leaked as text.
				let continuesTurn = false;
				if (softNonCompliant && softRequiredTool !== undefined) {
					SpeculativeOperationCoordinator.discardForMessage(message, "soft tool requirement deferred execution");
					// A soft-required tool is pending but the model called something else
					// (or yielded). Do NOT execute the detour — pair each call with a
					// skipped result and retry with a forced choice when supported. A model
					// that complies with the reminder pays no message-cache invalidation.
					// Re-engage so the loop never yields while the requirement is unmet.
					for (const toolCall of toolCalls) {
						// A call to the required tool that fails `satisfies` already did what the
						// generic notice asks; give it the host's notice naming the invocation needed.
						const wrongInvocationNotice =
							toolCall.name === softRequiredTool && softSatisfies?.(toolCall) === false
								? softUnsatisfiedNotice?.(toolCall)
								: undefined;
						const result = answerUnexecuted(
							toolCall,
							"skipped",
							wrongInvocationNotice ??
								`Not executed: call the \`${softRequiredTool}\` tool to resolve the pending action before using other tools.`,
							"skipped",
						);
						toolResults.push(result);
					}
					// Abort only after pairing the calls: a retry continues from this
					// transcript, and `agentLoopContinue` executes an unanswered tool-call
					// tail, which would run the calls the gate just refused.
					if (softRequirementState.escalations >= MAX_SOFT_TOOL_ESCALATIONS) {
						throw new AgentLoopError(
							`Soft tool requirement '${softRequiredTool}' was not satisfied after ${MAX_SOFT_TOOL_ESCALATIONS} retries; aborting to avoid an unbounded retry loop.`,
						);
					}
					softRequirementState.forcedToolChoice = { type: "tool", name: softRequiredTool };
					softRequirementState.escalations++;
					hasMoreToolCalls = true;
					continuesTurn = true;
				} else if (hasMoreToolCalls) {
					// A refusal accepted after the response was committed (a live claim's preparation settling late)
					// dispatches none of its tool calls: each is answered unexecuted, and the run ends with the refusal.
					if (record.refusal) {
						SpeculativeOperationCoordinator.discardForMessage(message, "request refused before dispatch");
						for (const toolCall of toolCalls) {
							answerUnexecuted(toolCall, "aborted", undefined, "aborted");
						}
						throw record.refusal.error;
					}
					const executionResult = await executeToolCalls(
						currentContext,
						message,
						signal,
						stream,
						config,
						owner,
						telemetry,
						invokeAgentSpan,
						[...liveAccepted, ...liveDeferred],
					);
					toolResults.push(...executionResult.toolResults);
					unresolvedToolCallIds = executionResult.unresolvedToolCallIds;

					for (const result of toolResults) {
						currentContext.messages.push(result);
						newMessages.push(result);
					}
					const injectedContext = injectExecutionAdditionalContext(
						currentContext,
						newMessages,
						stream,
						executionResult.additionalContext,
					);
					if (injectedContext) additionalMessages.push(injectedContext);
				} else if (toolCalls.length > 0) {
					SpeculativeOperationCoordinator.discardForMessage(
						message,
						deadlinePassed ? "deadline exceeded before dispatch" : "final message was not runnable",
					);
					// Turn ended on a non-runnable reason (`length` truncation) or deadline was exceeded
					// but left toolCall blocks behind. pair each with a placeholder result.
					const skipReason = deadlinePassed ? "aborted" : message.stopReason === "length" ? "length" : "skipped";
					const skipErrMsg = deadlinePassed ? "Deadline exceeded" : undefined;
					for (const toolCall of toolCalls) {
						const result = answerUnexecuted(
							toolCall,
							skipReason,
							skipErrMsg,
							deadlinePassed ? "aborted" : "skipped",
						);
						toolResults.push(result);
					}
					if (message.stopReason === "length" && toolResults.length > 0 && !deadlinePassed) {
						hasMoreToolCalls = true;
						continuesTurn = true;
					}
				}

				// A tool hook may mark its completed result as terminal (e.g. subagent yield).
				// Stop before the next provider call without changing external/user abort semantics.
				if (signal?.reason === TERMINAL_TOOL_RESULT_ABORT_REASON) {
					hasMoreToolCalls = false;
				}

				if (toolCalls.length > 0) {
					pausedTurnContinuations = 0;
					// The calls ran, but a paused reply leaves its turn open: the next request continues it.
					if (hasMoreToolCalls && message.stopDetails?.type === "pause_turn") continuesTurn = true;
				} else if (
					!hasMoreToolCalls &&
					message.stopReason === "stop" &&
					message.stopDetails?.type === "pause_turn" &&
					pausedTurnContinuations < MAX_PAUSED_TURN_CONTINUATIONS
				) {
					// Non-terminal stop: the provider ended the response but not the turn
					// (e.g. Codex `end_turn: false` on a commentary-only progress update).
					// Re-sample with the assistant message replayed so the model keeps
					// working; the next round folds steering/asides in like any other
					// mid-work turn.
					pausedTurnContinuations++;
					hasMoreToolCalls = true;
					continuesTurn = true;
				}
				await emitTurnEnd(stream, currentContext, message, toolResults, config, owner, signal, {
					additionalMessages,
					willContinue: hasMoreToolCalls && !isDeadlineExceeded(config.deadline),
					unresolvedToolCallIds,
					continuesTurn,
				});
				turnOpen = false;
				answersContext = hasMoreToolCalls;

				if (isDeadlineExceeded(config.deadline)) {
					endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
					return;
				}
				// On external abort (user interrupt), leave the steering queue intact: the
				// session aborts then continues, delivering the queue into a fresh run.
				// Draining it here would inject the messages right before a model call that
				// instantly aborts — message lands in history, agent never responds. The
				// mid-batch interrupt poll only peeks (hasSteeringMessages), so the queue
				// still owns every message until this dequeue.
				// Aborted: live-taken steering stays unrecorded, so the agent returns
				// it to the queue for the continuation run.
				const live = signal?.aborted ? [] : [...liveAccepted, ...liveDeferred];
				const deferred = liveDeferred;
				const liveReachedModel = !signal?.aborted && liveAccepted.length > 0;
				if (liveReachedModel) {
					for (const message of liveAccepted) {
						if (message.role === "user") message.liveSteered = true;
					}
				}
				liveAccepted = [];
				liveDeferred = [];
				if (liveReachedModel) {
					// The server continues from exactly this steering; anything else
					// queued now would not line up with its continuation, so it waits
					// for the next boundary (or is steered into that response). Held
					// input the steering's explicit item deferred rides that request.
					const carried = signal?.aborted
						? []
						: ((await loopOption<(signal: AbortSignal | undefined) => Promise<AgentMessage[]>>(
								config,
								LIVE_CARRY,
							)?.(signal)) ?? []);
					owner.complete();
					pendingMessages = carried.length > 0 ? [...live, ...carried] : live;
				} else {
					const steeringLaps = new Laps();
					const steering = signal?.aborted
						? []
						: [...live, ...((await config.getSteeringMessages?.(signal)) || [])];
					// Live input the provider declined goes out here as an ordinary batch: held input its explicit items
					// carry follows that batch in the same request.
					if (!signal?.aborted && deferred.length > 0) {
						const carried =
							(await loopOption<
								(signal: AbortSignal | undefined, deferred: readonly AgentMessage[]) => Promise<AgentMessage[]>
							>(config, LIVE_CARRY)?.(signal, deferred)) ?? [];
						steering.push(...carried);
					}
					owner.complete();
					steeringLaps.lap("steeringMs");
					if (steering.length > 0) deliveryLaps = steeringLaps;
					if (hasMoreToolCalls) {
						// Mid-work: fold any non-interrupting asides into the next turn alongside steering.
						const asides = signal?.aborted ? [] : resolveAsides(await config.getAsideMessages?.("work"), record);
						steeringLaps.lap("asidesMs");
						pendingMessages = asides.length > 0 ? [...steering, ...asides] : steering;
					} else {
						// Stop boundary: only steering (live user input) forces another turn here. Leave
						// asides for the outer drain below so a passive aside can't trigger an extra model
						// turn ahead of a queued follow-up — the outer drain batches asides + follow-ups together.
						pendingMessages = steering;
					}
				}
			}

			if (isDeadlineExceeded(config.deadline)) {
				endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
				return;
			}

			// Agent would stop here. Drain non-interrupting asides + follow-up messages.
			const yieldLaps = new Laps();
			await config.onBeforeYield?.();
			owner.complete();
			yieldLaps.lap("beforeYieldMs");

			if (isDeadlineExceeded(config.deadline)) {
				endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
				return;
			}
			// Skip queue drains when externally aborted (same stranding hazard as above).
			// Re-poll steering too: a steer can land between the stop-boundary dequeue
			// above and this yield point (e.g. queued while onBeforeYield ran). Without
			// this poll it would strand in the queue until the next manual prompt.
			const lateSteering = signal?.aborted ? [] : (await config.getSteeringMessages?.(signal)) || [];
			owner.complete();
			yieldLaps.lap("steeringMs");
			const asideMessages = signal?.aborted ? [] : resolveAsides(await config.getAsideMessages?.("stop"), record);
			yieldLaps.lap("asidesMs");
			let followUpMessages: AgentMessage[];
			try {
				followUpMessages = signal?.aborted ? [] : (await config.getFollowUpMessages?.(signal)) || [];
				owner.complete();
			} catch (error) {
				discardAsidesAndThrow(asideMessages, record, error);
			}
			yieldLaps.lap("followUpMs");
			if (lateSteering.length > 0 || asideMessages.length > 0 || followUpMessages.length > 0) {
				// Set as pending so the inner loop processes them before stopping.
				pendingMessages = [...lateSteering, ...asideMessages, ...followUpMessages];
				if (lateSteering.length > 0 || followUpMessages.length > 0) deliveryLaps = yieldLaps;
				continue;
			}

			// No more messages, exit
			break;
		}

		endAgentStream(stream, newMessages, telemetry, stepCounter.count, owner);
	} finally {
		active = false;
		try {
			try {
				discardAsides(pendingMessages, new Error("Aside message was not committed before the agent loop ended"));
			} finally {
				try {
					if (!preserveSoftRequirementState) {
						softRequirementState.id = undefined;
						softRequirementState.forcedToolChoice = undefined;
						softRequirementState.escalations = 0;
					}
				} finally {
					clearTimeout(deadlineTimer);
				}
			}
		} finally {
			// Exceptional exits and cleanup failures must finish at the same captured decision as fulfilled exits.
			owner.complete();
		}
	}
}

async function emitHarmonyAudit(
	config: AgentLoopConfig,
	interruption: HarmonyLeakInterruption,
	action: "truncate_resume" | "abort_retry" | "escalated",
	retryN: number,
): Promise<void> {
	await config.onHarmonyLeak?.(
		createHarmonyAuditEvent({
			action,
			detection: interruption.detection,
			model: config.getModel?.() ?? config.model,
			retryN,
			removed: interruption.removed,
		}),
	);
}

interface PreparedProviderCall {
	model: Model;
	context: Context;
	promptToolWireTools: Context["tools"];
	ownedDialect: Dialect | undefined;
	/** Steering source offered to the provider for this call. */
	liveSteering?: LiveSteeringChannel;
	/** Preparation phases of the call, when the loop times it ({@link RequestPreparation}). */
	laps?: Laps;
}

/** Request preparation that took at least this long logs at warn, so a slow step shows without debug logs. */
const SLOW_REQUEST_PREPARATION_MS = 1_000;

/**
 * Wall-clock phases of one model request's preparation, from its turn (or the earlier
 * dequeue of the input it carries) to the provider call, logged once: as the request
 * goes out (`sent`), or when its turn ends before it does (`aborted`, `stopped` by a
 * before-model gate, `failed`). Debug normally; warn from {@link SLOW_REQUEST_PREPARATION_MS}.
 */
class RequestPreparation {
	readonly laps: Laps;
	#ended = false;

	constructor(laps: Laps = new Laps()) {
		this.laps = laps;
	}

	/** Logs the phases unless already logged; `inputMessages` counts the input the request carries. */
	end(outcome: "sent" | "aborted" | "stopped" | "failed", inputMessages: number): void {
		if (this.#ended) return;
		this.#ended = true;
		const fields = { outcome, inputMessages, ...this.laps.record() };
		if (fields.totalMs >= SLOW_REQUEST_PREPARATION_MS) logger.warn("Slow model request preparation", fields);
		else logger.debug("Model request preparation", fields);
	}
}

/**
 * Classify the first `count` steering messages for a tool-batch interrupt:
 * any user-authored message wins, then agent-attributed user messages, else
 * system steering (advisor cards, hidden directives). Shared by the agent's
 * queue peek and the loop's live-taken steering.
 */
export function steeringQueueState(messages: readonly AgentMessage[], count = messages.length): SteeringQueueState {
	if (count === 0) return { queued: false };
	let hasAgentSteering = false;
	for (let i = 0; i < count; i++) {
		const message = messages[i];
		const role = "role" in message ? message.role : undefined;
		const attribution = "attribution" in message ? message.attribution : undefined;
		if (attribution === "user") return { queued: true, source: "user" };
		if (role !== "user") continue;
		if (attribution !== "agent") return { queued: true, source: "user" };
		hasAgentSteering = true;
	}
	return { queued: true, source: hasAgentSteering ? "agent" : "system" };
}

/**
 * Offer queued steering to a provider that can deliver it into the response it
 * is streaming. Latency decides whether steering lands before the model commits
 * to its next output, so claims convert only the steering batch — message-level
 * transforms (steering envelope, redaction) — never the whole transcript.
 * Provider-context transforms rewrite images, so image-bearing steering waits
 * for the boundary rather than risk bytes the next request would not replay.
 */
function openLiveSteering(
	config: AgentLoopConfig,
	loopSignal: AbortSignal | undefined,
	prepared: PreparedProviderCall,
): LiveSteeringChannel | undefined {
	const { getSteeringMessages, waitForSteeringMessages } = config;
	if (!getSteeringMessages || !waitForSteeringMessages || prepared.ownedDialect) return undefined;
	const bound = (signal: AbortSignal): AbortSignal => (loopSignal ? AbortSignal.any([signal, loopSignal]) : signal);
	return new LiveSteeringChannel({
		wait: signal => waitForSteeringMessages(bound(signal)),
		take: async signal => {
			const take =
				loopOption<(signal: AbortSignal) => Promise<AgentMessage[]>>(config, LIVE_TAKE) ?? getSteeringMessages;
			const messages = await take(bound(signal));
			if (messages.length > 0) config.onLiveSteeringTaken?.(messages);
			return messages;
		},
		// A withdrawal takes a live batch whole, so a claim holding withdrawn input hands nothing over.
		write: messages => {
			const withdrawn = loopOption<(message: AgentMessage) => boolean>(config, WITHDRAWN_INPUT);
			if (withdrawn && messages.some(withdrawn)) return false;
			loopOption<(messages: AgentMessage[]) => void>(config, LIVE_STEERING_WRITTEN)?.(messages);
			return true;
		},
		declined: messages => loopOption<(messages: AgentMessage[]) => void>(config, LIVE_STEERING_DECLINED)?.(messages),
		accepted: messages => loopOption<(messages: AgentMessage[]) => void>(config, LIVE_STEERING_ACCEPTED)?.(messages),
		toProvider: async (messages, signal) => {
			const transformed = config.transformContext
				? await config.transformContext(messages, bound(signal))
				: messages;
			const converted = normalizeMessagesForProvider(
				await config.convertToLlm(transformed, prepared.model),
				prepared.model,
			);
			const userMessages: UserMessage[] = [];
			for (const message of converted) {
				if (message.role !== "user") return undefined;
				if (typeof message.content !== "string" && message.content.some(part => part.type === "image")) {
					return undefined;
				}
				userMessages.push(message);
			}
			return userMessages.length > 0 ? userMessages : undefined;
		},
	});
}

async function prepareProviderCall(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	laps?: Laps,
): Promise<PreparedProviderCall> {
	const model = config.getModel?.() ?? config.model;
	// Read with the model: a host prompt rebuild can flip pruning during the awaits below.
	const pruneToolDescriptions = config.getPruneToolDescriptions?.() ?? !!config.pruneToolDescriptions;
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}
	laps?.lap("transformContextMs");

	const llmMessages = await config.convertToLlm(messages, model);
	laps?.lap("convertToLlmMs");
	const normalizedMessages = normalizeMessagesForProvider(llmMessages, model);
	// The committed tool head, when the host pinned one for this model: live getters cannot move the prefix.
	const wire = config.getWireTools?.(model);
	// An in-band dialect turns the model's text into calls: only with text tool calls allowed.
	const configuredDialect: Dialect | undefined = wire
		? wire.dialect
		: ((config.getDialect ? config.getDialect(model) : config.dialect) ??
			resolveOwnedDialectFromEnv(Bun.env.PI_DIALECT));
	const ownedDialect = config.textToolCalls !== false ? configuredDialect : undefined;
	const supportsVideoRead =
		model.compat !== undefined && "supportsVideoRead" in model.compat && model.compat.supportsVideoRead === true;
	const toolOptions: NormalizeToolsOptions = {
		injectIntent: !!config.intentTracing,
		intentDescription: config.intentDescription,
		pruneDescriptions: pruneToolDescriptions && !ownedDialect,
		supportsVideoRead,
	};
	let llmContext: Context = {
		systemPrompt: context.systemPrompt,
		messages: normalizedMessages,
		tools: wire ? [...wire.tools] : normalizeTools(context.tools, toolOptions),
	};
	// Before the transform too, so a request-size clamp in it measures the withdrawn definitions the provider
	// re-declares; recomputed below against what the transform returns. Standby tools are normalized like
	// `tools`, so a standby tool's definition matches the one it is sent with once active.
	if (config.sentToolDefinitions) {
		const standbyTools = wire ? [...wire.standby] : normalizeTools(context.standbyTools, toolOptions);
		llmContext = config.sentToolDefinitions.withInactiveTools(llmContext, standbyTools);
	}
	laps?.lap("buildContextMs");
	if (config.transformProviderContext) {
		llmContext = await config.transformProviderContext(llmContext, model, signal);
	}
	laps?.lap("transformProviderContextMs");

	let promptToolWireTools: Context["tools"];
	if (ownedDialect && llmContext.tools && llmContext.tools.length > 0) {
		promptToolWireTools = llmContext.tools;
		llmContext = {
			...llmContext,
			systemPrompt: inbandSystemPrompt(
				llmContext.systemPrompt ?? [],
				renderInbandToolPrompt(promptToolWireTools, ownedDialect),
				ownedDialect,
				model,
			),
			messages: encodeInbandToolHistory(llmContext.messages, ownedDialect, promptToolWireTools, model),
			// Defused by the two lines above; the in-band wrapper restores the reply.
			markupDefused: true,
			tools: undefined,
		};
	}
	// After `transformProviderContext`, so the recorded definitions are exactly what the provider receives.
	if (config.sentToolDefinitions) {
		if (llmContext.tools) config.sentToolDefinitions.record(llmContext.tools);
		if (llmContext.inactiveTools) config.sentToolDefinitions.record(llmContext.inactiveTools);
		// The transformed standby definitions, when no request has declared tools yet.
		llmContext = config.sentToolDefinitions.withInactiveTools(llmContext, llmContext.inactiveTools);
	}
	laps?.lap("finishContextMs");
	return { model, context: llmContext, promptToolWireTools, ownedDialect, laps };
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	telemetry: AgentTelemetry | undefined,
	invokeAgentSpan: Span | undefined,
	stepCounter: StepCounter,
	record: DispatchRefusalRecord,
	owner: AgentOperationOwner,
	streamFn?: StreamFn,
	harmonyRetryAttempt = 0,
	hostToolChoice?: ToolChoice,
	forcedToolChoice?: ToolChoice,
	prepared?: PreparedProviderCall,
	onProviderStart?: () => void,
	canDispatchFinalToolCalls?: (message: AssistantMessage) => boolean,
	/** Accepts the request ({@link INPUT_SENT}). */
	onAccepted?: () => void,
): Promise<AssistantMessage> {
	const providerCall = prepared ?? (await prepareProviderCall(context, config, signal));
	const { model, context: llmContext, promptToolWireTools, ownedDialect } = providerCall;

	const streamFunction = streamFn || streamSimple;

	const dynamicReasoning = config.getReasoning?.();
	const dynamicDisableReasoning = config.getDisableReasoning?.();
	// `getServiceTier` is authoritative when present (replaces the static tier
	// for both the wire request and telemetry), so callers can scope priority
	// per model without touching the shared session `serviceTier`.
	const effectiveServiceTier = config.getServiceTier ? config.getServiceTier(model) : config.serviceTier;
	const harmonyMitigationEnabled = isHarmonyLeakMitigationTarget(model);
	const harmonyAbortController = harmonyMitigationEnabled ? new AbortController() : undefined;
	const requestSignal = harmonyAbortController
		? signal
			? AbortSignal.any([signal, harmonyAbortController.signal])
			: harmonyAbortController.signal
		: signal;
	// Owned tool calling: aborted by the stream wrapper when the model starts
	// fabricating a `<tool_response>`, so the provider stops generating the rest of
	// the hallucinated turn. Merged into the provider signal ONLY (not
	// `requestSignal`), so it cancels the request without tripping the loop's
	// external-abort handling (`abortRacePromise` / `requestSignal.aborted`).
	const promptToolAbortController = ownedDialect ? new AbortController() : undefined;
	// The run's refusal ends this call at once, whatever the provider sends after it: it aborts the call's private
	// provider work (never the caller's signal) and ends the wait for the provider's next event with the refusal.
	const raceSignal = requestSignal ? AbortSignal.any([requestSignal, owner.signal]) : owner.signal;
	const finalRequestSignal = promptToolAbortController
		? AbortSignal.any([raceSignal, promptToolAbortController.signal])
		: raceSignal;
	// The credential is chosen for the tier this request will ask for.
	const requestApiKey = withRequestServiceTier(
		(config.getApiKey ? await config.getApiKey(model) : undefined) ?? config.apiKey,
		effectiveServiceTier,
	);
	let resolvedCredential: ApiKeyResolution;
	const resolvedApiKey = await resolveApiKeyOnce(requestApiKey, finalRequestSignal, resolved => {
		resolvedCredential = resolved;
	});
	providerCall.laps?.lap("apiKeyMs");
	const apiKey = isApiKeyResolver(requestApiKey)
		? seedApiKeyResolver(resolvedCredential ?? resolvedApiKey, requestApiKey)
		: requestApiKey;

	// Re-resolve metadata after credential selection so the per-request value
	// reflects the credential actually used, not the snapshot from AgentLoopConfig construction.
	const resolvedMetadata = config.metadataResolver ? config.metadataResolver(model.provider) : config.metadata;
	const effectiveTemperature =
		harmonyRetryAttempt > 0 && config.temperature !== undefined ? config.temperature + 0.05 : config.temperature;
	// Owned tool calling sends no native tools, so any tool_choice would error.
	const effectiveToolChoice = ownedDialect ? undefined : (hostToolChoice ?? forcedToolChoice ?? config.toolChoice);
	const effectiveReasoning = dynamicReasoning ?? config.reasoning;
	const effectiveDisableReasoning = dynamicDisableReasoning ?? config.disableReasoning;
	// `getCwd` is read once per LLM call so a mid-run session move (`/move`) reaches
	// workspace-scoped provider discovery; falls back to the static `cwd` when unset.
	const effectiveCwd = config.getCwd?.() ?? config.cwd;

	const chatStepNumber = stepCounter.count;
	stepCounter.count += 1;
	const chatSpan = startChatSpan(telemetry, model, {
		parent: invokeAgentSpan,
		stepNumber: chatStepNumber,
		request: {
			maxTokens: config.maxTokens,
			temperature: effectiveTemperature,
			topP: config.topP,
			topK: config.topK,
			presencePenalty: config.presencePenalty,
			serviceTier: effectiveServiceTier,
			reasoningEffort: typeof effectiveReasoning === "string" ? effectiveReasoning : undefined,
			toolChoice: effectiveToolChoice,
			tools: llmContext.tools,
			systemPrompt: llmContext.systemPrompt,
			messages: llmContext.messages,
		},
	});

	// Wrap the user-supplied onResponse so we always observe response headers
	// for telemetry (`ChatUsageEvent.headers`, gateway auto-detection) without
	// stealing them from the configured hook.
	let capturedHeaders: Readonly<Record<string, string>> | undefined;
	const userOnResponse = config.onResponse;
	const captureOnResponse: AgentLoopConfig["onResponse"] = (response, modelInfo) => {
		capturedHeaders = response.headers;
		return userOnResponse?.(response, modelInfo);
	};

	// Cursor executes its tools server-side during the stream and hands each
	// result to `cursorOnToolResult`; the host persists them after the assistant
	// message, so this loop never runs them and never sees them. A follow-up the
	// loop picks up after this turn needs them in its own context, or the next
	// request rebuilds this turn with every call unpaired. The host follows the
	// results with one message carrying their passive context, so that is
	// mirrored too. Entries are reserved synchronously so concurrent transforms
	// keep their arrival order. When the server re-sends a call it already ran
	// (issue #15749), the newer result replaces the earlier one, matching the
	// single result the host persists.
	const cursorToolResults: {
		result: ToolResultMessage;
		additionalContext: string | undefined;
		/** The host transform, which the provider does not always await. */
		pending: Promise<void>;
	}[] = [];
	const userCursorOnToolResult = config.cursorOnToolResult;
	const collectCursorToolResult: AgentLoopConfig["cursorOnToolResult"] = userCursorOnToolResult
		? async rawResult => {
				const result = transformToolResultMessage(rawResult, config.transformToolResult, config.sanitizeToolText);
				const superseded = cursorToolResults.findIndex(entry => entry.result.toolCallId === result.toolCallId);
				if (superseded >= 0) cursorToolResults.splice(superseded, 1);
				// Read before the transform, which may return a message without it.
				const additionalContext = (result as ToolResultWithAdditionalContext)[TOOL_RESULT_ADDITIONAL_CONTEXT];
				const { promise: pending, resolve: settle } = Promise.withResolvers<void>();
				const entry = { result, additionalContext, pending };
				cursorToolResults.push(entry);
				try {
					const settled = await userCursorOnToolResult(result);
					entry.result = transformToolResultMessage(
						settled ?? result,
						config.transformToolResult,
						config.sanitizeToolText,
					);
					return settled ? entry.result : settled;
				} finally {
					settle();
				}
			}
		: undefined;
	// Like the host before it persists, wait for transforms still running so the
	// next request carries the result the transcript stores.
	const appendCursorToolResults = async (): Promise<void> => {
		await Promise.all(cursorToolResults.map(entry => entry.pending));
		for (const { result } of cursorToolResults) context.messages.push(result);
		const additionalContext = joinAdditionalContext(cursorToolResults.map(entry => entry.additionalContext));
		if (additionalContext !== undefined) context.messages.push(createAdditionalContextMessage(additionalContext));
		owner.complete();
	};

	const finishChat = async (message: AssistantMessage): Promise<void> => {
		await finishChatSpan(telemetry, chatSpan, message, {
			stepNumber: chatStepNumber,
			modelId: model.id,
			serviceTier: effectiveServiceTier,
			responseHeaders: capturedHeaders,
			baseUrl: model.baseUrl,
		});
		if (record.refusal) {
			// The assistant was already published before its terminal hook ran. Pair its unstarted calls before
			// completion restores the refusal; the caller must not lose those results when the call cannot return.
			for (const toolCall of message.content) {
				if (toolCall.type !== "toolCall" || (toolCall as CursorExecResolvedCarrier)[kCursorExecResolved] === true) {
					continue;
				}
				if (cursorToolResults.some(entry => entry.result.toolCallId === toolCall.id)) continue;
				appendUnexecutedToolResult(toolCall, stream, context, config, telemetry, "aborted", undefined, "aborted");
			}
		}
		owner.complete();
	};

	try {
		const result = await runInActiveSpan(chatSpan, async () => {
			if (model.api === "cursor-agent" && !config.cursorExecHandlers && config.loadCursorExecHandlers) {
				config.cursorExecHandlers = await config.loadCursorExecHandlers();
			}
			onProviderStart?.();
			owner.complete();
			// The request is dispatched once its admission passed: a send refused there dispatched nothing. A stream
			// function that runs no admission dispatches with its first event, unless a refusal came first.
			let dispatchNoted = false;
			const noteDispatch = (): void => {
				if (dispatchNoted || record.refusal) return;
				dispatchNoted = true;
				config.onModelCallDispatch?.(llmContext);
			};
			config.onModelCallHandoff?.();
			let response = await streamFunction(model, llmContext, {
				...config,
				apiKey,
				metadata: resolvedMetadata,
				toolChoice: effectiveToolChoice,
				reasoning: effectiveReasoning,
				disableReasoning: effectiveDisableReasoning,
				temperature: effectiveTemperature,
				serviceTier: effectiveServiceTier,
				cwd: effectiveCwd,
				signal: finalRequestSignal,
				onResponse: captureOnResponse,
				onDispatchRefusal: record.refuse,
				beforeDispatch: () => {
					config.beforeDispatch?.();
					noteDispatch();
				},
				cursorOnToolResult: collectCursorToolResult,
				liveSteering: providerCall.liveSteering,
			});
			if (promptToolWireTools && ownedDialect) {
				// Re-materialize in-band tool-call text as native toolCall content blocks
				// so the rest of the loop executes them unchanged. When the model starts
				// fabricating tool results, the abort callback cancels the provider — unless
				// `abortOnFabricatedToolResult` is false, in which case the stream drains and
				// the fabricated continuation is discarded without aborting.
				response = wrapInbandToolStream(
					response,
					promptToolWireTools,
					ownedDialect,
					() => promptToolAbortController?.abort(),
					config.abortOnFabricatedToolResult ?? true,
					model,
				);
			}

			let partialMessage: AssistantMessage | null = null;
			let addedPartial = false;
			// Previous `message_update` snapshot for the incremental rebuild below;
			// null until the turn's `start` event seeds it.
			let turnSnapshot: AssistantMessage | null = null;
			// Content indices of blocks that started streaming but have not ended
			// yet — re-cloned on every delta because live blocks may be patched
			// without a paired event (Cursor's silent edit-block merge).
			const openBlocks = new Set<number>();
			const completedToolCallIds = new Set<string>();
			const argStreams = new Map<number, { id: string; stream: AgentToolArgStream }>();
			const cancelArgStreams = (): void => {
				for (const { id, stream: argStream } of argStreams.values()) {
					try {
						argStream.cancel();
					} catch (error) {
						logger.debug("Tool argument stream cancel failed", { toolCallId: id, error });
					}
				}
				argStreams.clear();
			};
			const speculationConfig =
				config.speculativeToolExecution?.enabled === true ? config.speculativeToolExecution : undefined;
			const speculationCoordinator = speculationConfig
				? new SpeculativeOperationCoordinator(speculationConfig, owner)
				: undefined;
			const speculationPlansFromStream =
				!config.transformAssistantMessage || config.transformAssistantMessagePreservesToolCalls === true;

			let providerStreamSettled = false;
			let speculationSettled = false;
			const responseIterator = response[Symbol.asyncIterator]();
			const finishAbortedStream = async (): Promise<AssistantMessage> => {
				try {
					const cleanup = responseIterator.return?.();
					if (cleanup) void cleanup.catch(() => {});
				} catch {
					// Provider cancellation failures cannot change the committed aborted message.
				}
				await speculationCoordinator?.close("run aborted");
				speculationSettled = true;
				// A refusal the run accepted before the cancellation is the call's outcome, not an aborted message.
				record.throwIfRefused();
				const aborted = emitAbortedAssistantMessage(
					partialMessage,
					addedPartial,
					completedToolCallIds,
					context,
					config,
					stream,
					requestSignal,
				);
				await finishChat(aborted);
				return aborted;
			};

			// Set up a single abort race: register the abort listener once for the whole
			// stream and reuse the same race promise for every iterator.next() instead of
			// allocating Promise.withResolvers and add/removeEventListener per event. The
			// run's refusal ends the race too.
			let abortRacePromise: Promise<typeof ABORTED> | undefined;
			let detachAbortListener: (() => void) | undefined;
			if (raceSignal) {
				if (raceSignal.aborted) {
					return await finishAbortedStream();
				}
				const { promise, resolve } = Promise.withResolvers<typeof ABORTED>();
				const onAbort = () => resolve(ABORTED);
				raceSignal.addEventListener("abort", onAbort, { once: true });
				abortRacePromise = promise;
				detachAbortListener = () => raceSignal.removeEventListener("abort", onAbort);
			}

			try {
				while (true) {
					let next: IteratorResult<AssistantMessageEvent>;
					if (abortRacePromise) {
						const result = await Promise.race([responseIterator.next(), abortRacePromise]);
						if (result === ABORTED) {
							return await finishAbortedStream();
						}
						next = result;
					} else {
						next = await responseIterator.next();
					}
					if (next.done) {
						providerStreamSettled = true;
						break;
					}

					const event = next.value;
					noteDispatch();
					if (event.type === "done" || event.type === "error") {
						const result = await response.result();
						const streamedContent = turnSnapshot?.content;
						// The shared watchdog can finish with an empty error after the UI
						// received output. Preserve the last snapshot so recovery sees it.
						const timedOutAfterOutput =
							result.stopReason === "error" &&
							result.content.length === 0 &&
							AIError.is(result.errorId, AIError.Flag.Timeout) &&
							streamedContent !== undefined &&
							streamedContent.length > 0;
						let finalMessage = timedOutAfterOutput
							? retainCompletedToolCalls({ ...result, content: streamedContent }, completedToolCallIds)
							: recoverTransientErrorToolTurn(
									retainCompletedToolCalls(result, completedToolCallIds),
									context.tools ?? [],
								);
						// The run's refusal, from any channel, ends the call before its result is projected: no
						// Harmony recovery, transform or tool dispatch acts on a result that came after it.
						record.throwIfRefused();
						if (harmonyMitigationEnabled) {
							const detection = detectHarmonyLeakInAssistantMessage(finalMessage);
							if (detection) {
								const recovered = recoverHarmonyToolCall(finalMessage, detection);
								const removed = recovered?.removed ?? extractHarmonyRemoved(finalMessage, detection);
								if (addedPartial) {
									emitDiscardedHarmonyPartial(
										partialMessage,
										stream,
										`Discarded after GPT-5 Harmony protocol leakage (${signalListLabel(detection.signals)})`,
									);
									context.messages.pop();
									addedPartial = false;
								}
								throw new HarmonyLeakInterruption(detection, removed, recovered);
							}
						}
						if (event.type === "done" && !addedPartial) {
							if (raceSignal?.aborted) return await finishAbortedStream();
							onAccepted?.();
						}
						finalMessage = snapshotAssistantMessage(finalMessage);
						// Expand inline macros (and any other registered rewrite) on the
						// finalized message before it reaches the context, the UI, or tool
						// dispatch — so a single mutation is the source of truth for all three.
						if (config.transformAssistantMessage) {
							await config.transformAssistantMessage(finalMessage, requestSignal, {
								model,
								dialect: promptToolWireTools ? ownedDialect : undefined,
							});
							record.throwIfRefused();
						}
						restoreReply(
							finalMessage,
							model,
							promptToolWireTools ? ownedDialect : undefined,
							promptToolWireTools ?? llmContext.tools,
						);
						// A pre-dispatch hook may request approval or change external state, so
						// do not run it until the outer loop has established this tool turn can
						// actually dispatch. The same gate keeps stream sessions from reaching
						// dispatch for truncated, expired, or soft-tool-rejected turns.
						const finalToolCallsCanDispatch =
							owner.canStart() &&
							!requestSignal?.aborted &&
							(canDispatchFinalToolCalls?.(finalMessage) ??
								(finalMessage.stopReason !== "error" &&
									finalMessage.stopReason !== "aborted" &&
									finalMessage.stopReason !== "length"));
						const preparedDispatch = finalToolCallsCanDispatch
							? await prepareToolCallDispatch(finalMessage, context, config, owner, requestSignal)
							: undefined;
						if (preparedDispatch?.size) {
							preparedDispatchByMessage.set(finalMessage, preparedDispatch);
						}
						if (speculationCoordinator) {
							if (!finalToolCallsCanDispatch || !preparedDispatch) {
								await speculationCoordinator.close("final message cannot reach tool dispatch");
							} else {
								await speculationCoordinator.reconcileFinalCalls(
									speculativeFinalCalls(
										finalMessage,
										preparedDispatch,
										config.transformToolCallArguments,
										owner,
									),
								);
								speculationCoordinator.attach(finalMessage);
							}
						}
						// Nor one accepted while the result's tool calls were prepared for dispatch.
						record.throwIfRefused();
						if (addedPartial) {
							context.messages[context.messages.length - 1] = finalMessage;
						} else {
							context.messages.push(finalMessage);
						}
						await appendCursorToolResults();
						if (!addedPartial) {
							stream.push({ type: "message_start", message: snapshotAssistantMessage(finalMessage) });
						}
						stream.push({ type: "message_end", message: snapshotAssistantMessage(finalMessage) });
						await finishChat(finalMessage);
						speculationSettled = true;
						providerStreamSettled = true;
						return finalMessage;
					}
					if (raceSignal?.aborted) {
						return await finishAbortedStream();
					}

					if (event.type === "toolcall_start") {
						const block = event.partial.content[event.contentIndex];
						if (block?.type === "toolCall") {
							const tool = resolveToolForCall(context.tools, block, config.resolveFallbackTool);
							if (tool?.openArgStream) {
								try {
									const argStream = tool.openArgStream({
										toolCallId: block.id,
										toolName: block.name,
										customWireName: block.customWireName,
										emit: update =>
											stream.push({
												type: "tool_stream_update",
												toolCallId: block.id,
												toolName: block.name,
												update,
											}),
									});
									if (argStream) argStreams.set(event.contentIndex, { id: block.id, stream: argStream });
								} catch (error) {
									logger.debug("Tool argument stream open failed", { toolCallId: block.id, error });
								}
							}
						}
					} else if (event.type === "toolcall_delta") {
						const entry = argStreams.get(event.contentIndex);
						if (entry) {
							try {
								entry.stream.push(event.delta);
							} catch (error) {
								logger.debug("Tool argument stream push failed", { toolCallId: entry.id, error });
							}
						}
					} else if (event.type === "toolcall_end") {
						const entry = argStreams.get(event.contentIndex);
						if (entry) {
							try {
								entry.stream.end(event.toolCall.arguments);
							} catch (error) {
								logger.debug("Tool argument stream end failed", { toolCallId: entry.id, error });
							} finally {
								argStreams.delete(event.contentIndex);
							}
						}
					}

					switch (event.type) {
						case "start":
							partialMessage = event.partial;
							if (addedPartial) {
								context.messages[context.messages.length - 1] = partialMessage;
								completedToolCallIds.clear();
								// `message` and `assistantMessageEvent.partial` intentionally share one
								// immutable snapshot of the streaming partial: every message_update
								// consumer treats both as read-only, so cloning the identical partial
								// twice per delta was pure waste.
								const messageSnapshot = snapshotAssistantMessage(partialMessage);
								turnSnapshot = messageSnapshot;
								openBlocks.clear();
								stream.push({
									type: "message_update",
									assistantMessageEvent: snapshotAssistantMessageEvent(event, messageSnapshot),
									message: messageSnapshot,
								});
							} else {
								context.messages.push(partialMessage);
								addedPartial = true;
								turnSnapshot = snapshotAssistantMessage(partialMessage);
								onAccepted?.();
								stream.push({ type: "message_start", message: turnSnapshot });
							}
							break;

						case "text_start":
						case "text_delta":
						case "text_end":
						case "image_end":
						case "thinking_start":
						case "thinking_delta":
						case "thinking_end":
						case "toolcall_start":
						case "toolcall_delta":
						case "toolcall_end":
							if (partialMessage) {
								if (
									event.type === "toolcall_start" &&
									speculationCoordinator &&
									speculationPlansFromStream &&
									owner.canStart()
								) {
									// Stream sessions plan from pre-transform arguments: with a
									// transformer that may rewrite calls, the authoritative call may
									// differ, so any speculative work started from the original would
									// be phantom I/O.
									const toolCall = event.partial.content[event.contentIndex];
									if (toolCall?.type === "toolCall") {
										const tool = context.tools?.find(candidate => candidate.name === toolCall.name);
										try {
											const session = await tool?.speculation?.stream?.open({
												coordinator: speculationCoordinator,
												parentToolCallId: toolCall.id,
											});
											if (session) {
												if (
													!owner.canStart() ||
													!speculationCoordinator.registerStreamSession(toolCall.id, session)
												) {
													await session.discard("stream speculation coordinator rejected session");
												}
											}
										} catch {
											await speculationCoordinator.discardStreamSession(
												toolCall.id,
												"stream speculation policy failed to open",
											);
										}
									}
								}
								if (event.type === "toolcall_delta") {
									const toolCall = event.partial.content[event.contentIndex];
									if (toolCall?.type === "toolCall") {
										try {
											await speculationCoordinator
												?.streamSession(toolCall.id)
												?.update(toolCall, getStreamingPartialJson(toolCall));
										} catch {
											await speculationCoordinator?.discardStreamSession(
												toolCall.id,
												"stream speculation update failed",
											);
										}
									}
								}
								if (event.type === "toolcall_end") {
									completedToolCallIds.add(event.toolCall.id);
									const session = speculationCoordinator?.streamSession(event.toolCall.id);
									try {
										await session?.finalize({
											toolCall: event.toolCall,
											args:
												event.toolCall.arguments && typeof event.toolCall.arguments === "object"
													? (event.toolCall.arguments as Record<string, unknown>)
													: {},
										});
									} catch {
										await speculationCoordinator?.discardStreamSession(
											event.toolCall.id,
											"stream speculation finalize failed",
										);
									}
								}
								partialMessage = event.partial;
								context.messages[context.messages.length - 1] = partialMessage;
								config.onAssistantMessageEvent?.(partialMessage, event);
								// Track which blocks are still streaming: open blocks are
								// re-cloned on every delta, finalized blocks are shared.
								const contentIndex = (event as { contentIndex?: number }).contentIndex;
								if (contentIndex !== undefined) {
									if (event.type.endsWith("_start")) openBlocks.add(contentIndex);
									else if (event.type.endsWith("_end")) openBlocks.delete(contentIndex);
								}
								// READ-ONLY-CONSUMER INVARIANT: `message` and
								// `assistantMessageEvent.partial` intentionally share one snapshot,
								// and the snapshot is rebuilt incrementally — only the delta's
								// block, open blocks, and newly appended blocks are deep-cloned;
								// finalized blocks are carried over from the previous snapshot by
								// reference (see `snapshotAssistantMessageIncremental`), so they are
								// shared across ALL message_update snapshots of the turn.
								// Consumers MUST treat both fields — and every content block inside
								// them — as read-only: mutating a snapshot would corrupt every
								// earlier and later snapshot of the turn, not just this one. In
								// exchange, per-delta work is proportional to the live stream
								// instead of the whole turn (issue #10605).
								const messageSnapshot: AssistantMessage = turnSnapshot
									? snapshotAssistantMessageIncremental(
											partialMessage,
											turnSnapshot,
											contentIndex ?? -1,
											openBlocks,
										)
									: snapshotAssistantMessage(partialMessage);
								turnSnapshot = messageSnapshot;
								stream.push({
									type: "message_update",
									assistantMessageEvent: snapshotAssistantMessageEvent(event, messageSnapshot),
									message: messageSnapshot,
								});
							}
							break;
					}
				}
			} finally {
				detachAbortListener?.();
				cancelArgStreams();
				if (!providerStreamSettled) {
					await speculationCoordinator?.close("provider stream failed");
					speculationSettled = true;
				}
			}

			try {
				let trailing = recoverTransientErrorToolTurn(
					retainCompletedToolCalls(await response.result(), completedToolCallIds),
					context.tools ?? [],
				);
				// As for a terminal event: the run's refusal ends the call before this result is projected.
				record.throwIfRefused();
				if (harmonyMitigationEnabled) {
					const detection = detectHarmonyLeakInAssistantMessage(trailing);
					if (detection) {
						const recovered = recoverHarmonyToolCall(trailing, detection);
						const removed = recovered?.removed ?? extractHarmonyRemoved(trailing, detection);
						if (addedPartial) {
							emitDiscardedHarmonyPartial(
								partialMessage,
								stream,
								`Discarded after GPT-5 Harmony protocol leakage (${signalListLabel(detection.signals)})`,
							);
							context.messages.pop();
							addedPartial = false;
						}
						throw new HarmonyLeakInterruption(detection, removed, recovered);
					}
				}
				if (!addedPartial && trailing.stopReason !== "error" && trailing.stopReason !== "aborted") {
					if (raceSignal?.aborted) return await finishAbortedStream();
					onAccepted?.();
				}
				if (config.transformAssistantMessage) {
					await config.transformAssistantMessage(trailing, requestSignal, {
						model,
						dialect: promptToolWireTools ? ownedDialect : undefined,
					});
					record.throwIfRefused();
				}
				restoreReply(
					trailing,
					model,
					promptToolWireTools ? ownedDialect : undefined,
					promptToolWireTools ?? llmContext.tools,
				);
				trailing = snapshotAssistantMessage(trailing);
				const finalToolCallsCanDispatch =
					owner.canStart() &&
					!requestSignal?.aborted &&
					(canDispatchFinalToolCalls?.(trailing) ??
						(trailing.stopReason !== "error" &&
							trailing.stopReason !== "aborted" &&
							trailing.stopReason !== "length"));
				const preparedDispatch = finalToolCallsCanDispatch
					? await prepareToolCallDispatch(trailing, context, config, owner, requestSignal)
					: undefined;
				if (preparedDispatch?.size) {
					preparedDispatchByMessage.set(trailing, preparedDispatch);
				}
				if (speculationCoordinator) {
					if (!finalToolCallsCanDispatch || !preparedDispatch) {
						await speculationCoordinator.close("final message cannot reach tool dispatch");
					} else {
						await speculationCoordinator.reconcileFinalCalls(
							speculativeFinalCalls(trailing, preparedDispatch, config.transformToolCallArguments, owner),
						);
						speculationCoordinator.attach(trailing);
					}
				}
				record.throwIfRefused();
				if (addedPartial) {
					context.messages[context.messages.length - 1] = trailing;
				} else {
					context.messages.push(trailing);
					stream.push({ type: "message_start", message: snapshotAssistantMessage(trailing) });
				}
				await appendCursorToolResults();
				stream.push({ type: "message_end", message: snapshotAssistantMessage(trailing) });
				await finishChat(trailing);
				speculationSettled = true;
				providerStreamSettled = true;
				return trailing;
			} catch (error) {
				if (!speculationSettled) {
					await speculationCoordinator?.close("provider stream finalization failed");
				}
				throw error;
			}
		});
		owner.complete();
		return result;
	} catch (err) {
		if (chatSpan) {
			failChatSpan(telemetry, chatSpan, {
				errorObject: record.refusal ? refusalTelemetryError(record.outcome(err)) : err,
				responseHeaders: capturedHeaders,
				baseUrl: model.baseUrl,
			});
		}
		throw err;
	}
}

/**
 * Restore `message`'s visible text once every recovery that reads it has run; a Cursor request is never
 * defused. `tools` are the request's: an edit payload tool among them had its edit headers defused too.
 */
function restoreReply(
	message: AssistantMessage,
	model: Model,
	dialect: Dialect | undefined,
	tools: Context["tools"],
): void {
	if (model.api !== "cursor-agent") restoreReplyText(message, model, dialect, editPayloadTools(tools).size > 0);
}

function retainCompletedToolCalls(
	message: AssistantMessage,
	completedToolCallIds: ReadonlySet<string>,
): AssistantMessage {
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return message;
	let droppedIncompleteToolCall = false;
	const content = message.content.filter(block => {
		if (block.type !== "toolCall") return true;
		const keep = completedToolCallIds.has(block.id);
		if (!keep) droppedIncompleteToolCall = true;
		return keep;
	});
	if (!droppedIncompleteToolCall) return message;
	// Hosts recognize a refusal by its stop details; it stays a refusal without the unfinished call.
	if (isProviderRefusalMessage(message)) return { ...message, content };
	return {
		...message,
		content,
		stopDetails:
			message.stopDetails?.type === STREAM_INTERRUPTED_AFTER_CONTENT_STOP_DETAIL
				? message.stopDetails
				: {
						type: STREAM_INTERRUPTED_AFTER_CONTENT_STOP_DETAIL,
						category: message.stopDetails?.type ?? null,
						explanation: message.stopDetails?.explanation ?? message.errorMessage ?? null,
					},
	};
}

function recoverTransientErrorToolTurn(
	message: AssistantMessage,
	availableTools: ReadonlyArray<Pick<AgentTool, "name" | "customWireName">>,
): AssistantMessage {
	if (message.stopReason !== "error") return message;
	const toolCalls = message.content.filter(block => block.type === "toolCall");
	if (toolCalls.length === 0) return message;
	const stopDetailType = message.stopDetails?.type;
	const stopDetailCategory = message.stopDetails?.category;
	if (
		stopDetailType === "refusal" ||
		stopDetailType === "sensitive" ||
		stopDetailCategory === "refusal" ||
		stopDetailCategory === "sensitive"
	)
		return message;
	const availableToolNames = new Set<string>();
	for (const tool of availableTools) {
		availableToolNames.add(tool.name);
		if (tool.customWireName !== undefined) availableToolNames.add(tool.customWireName);
	}
	if (!toolCalls.every(toolCall => availableToolNames.has(toolCall.name))) return message;
	const errorText = `${message.errorMessage ?? ""}\n${message.stopDetails?.explanation ?? ""}`;
	if (
		!AIError.isStreamReadErrorText(errorText) &&
		!AIError.isStreamEnvelopeErrorText(errorText) &&
		!AIError.isTransientStreamParseError(message.errorMessage) &&
		!AIError.isTransientStreamParseError(message.stopDetails?.explanation)
	)
		return message;
	return {
		...message,
		stopReason: "toolUse",
		stopDetails:
			message.stopDetails?.type === STREAM_INTERRUPTED_AFTER_CONTENT_STOP_DETAIL
				? message.stopDetails
				: {
						type: STREAM_INTERRUPTED_AFTER_CONTENT_STOP_DETAIL,
						category: message.stopDetails?.type ?? null,
						explanation: message.stopDetails?.explanation ?? message.errorMessage ?? null,
					},
		errorMessage: undefined,
		errorId: undefined,
		errorStatus: undefined,
	};
}

function emitDiscardedHarmonyPartial(
	partialMessage: AssistantMessage | null,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	errorMessage: string,
): void {
	if (!partialMessage) return;
	stream.push({
		type: "message_end",
		message: snapshotAssistantMessage({ ...partialMessage, stopReason: "error", errorMessage }),
	});
}

function isStringRecord(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every(child => typeof child === "string");
}

function toolScopedAbortReason(signal: AbortSignal | undefined): ToolScopedAbortReason | undefined {
	const reason = signal?.reason;
	if (!reason || typeof reason !== "object") return undefined;
	if (Reflect.get(reason, "kind") !== "tool-scoped-abort") return undefined;
	if (typeof Reflect.get(reason, "message") !== "string") return undefined;
	if (typeof Reflect.get(reason, "defaultToolCallMessage") !== "string") return undefined;
	return isStringRecord(Reflect.get(reason, "toolCallMessages")) ? reason : undefined;
}

function buildToolCallAbortMessages(
	message: AssistantMessage,
	reason: ToolScopedAbortReason,
): Record<string, string> | undefined {
	let hasToolCall = false;
	const messages: Record<string, string> = {};
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		hasToolCall = true;
		messages[block.id] = reason.toolCallMessages[block.id] ?? reason.defaultToolCallMessage;
	}
	return hasToolCall ? messages : undefined;
}

/** Resolve the human-readable reason an abort carried. A caller that aborts via
 *  `AbortController.abort(reason)` with a string or a non-`AbortError` `Error`
 *  (e.g. the coding agent's user-interrupt label) gets that text surfaced on the
 *  synthesized assistant message's `errorMessage`; a bare `abort()` (whose
 *  `signal.reason` is the default `AbortError` `DOMException`) falls back to the
 *  generic sentinel that downstream renderers treat as "no specific reason". */
export function abortReasonText(signal: AbortSignal | undefined): string {
	return toolScopedAbortReason(signal)?.message ?? AIError.callerAbortReason(signal) ?? "Request was aborted";
}

function emitAbortedAssistantMessage(
	partialMessage: AssistantMessage | null,
	addedPartial: boolean,
	completedToolCallIds: ReadonlySet<string>,
	context: AgentContext,
	config: AgentLoopConfig,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	requestSignal: AbortSignal | undefined,
): AssistantMessage {
	const model = config.getModel?.() ?? config.model;
	const errorMessage = abortReasonText(requestSignal);
	const errorId =
		errorMessage === "Request was aborted"
			? AIError.create(AIError.Flag.Abort)
			: AIError.classify(requestSignal?.reason) || undefined;
	const base: AssistantMessage = partialMessage
		? { ...partialMessage, stopReason: "aborted", errorMessage, errorId }
		: {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "aborted",
				errorMessage,
				errorId,
				timestamp: Date.now(),
			};
	// Only tool calls that reached `toolcall_end` survive abort/error replay. A
	// labeled user interrupt still surfaces through `errorMessage`, but partial
	// tool arguments are unsafe to keep and can carry incomplete provider IDs.
	const retained = retainCompletedToolCalls(base, completedToolCallIds);
	const scopedAbort = toolScopedAbortReason(requestSignal);
	const toolCallAbortMessages = scopedAbort ? buildToolCallAbortMessages(retained, scopedAbort) : undefined;
	if (toolCallAbortMessages) {
		retained.toolCallAbortMessages = toolCallAbortMessages;
	}
	const abortedMessage = snapshotAssistantMessage(retained);
	if (addedPartial) {
		context.messages[context.messages.length - 1] = abortedMessage;
	} else {
		context.messages.push(abortedMessage);
		stream.push({ type: "message_start", message: snapshotAssistantMessage(abortedMessage) });
	}
	stream.push({ type: "message_end", message: snapshotAssistantMessage(abortedMessage) });
	return abortedMessage;
}

/** Per-call outcome of the pre-dispatch prepare phase (validation + `beforeToolCall`). */
interface PreparedToolCall {
	tool: AgentTool<any> | undefined;
	/** Validated (possibly hook-revised) execution args; raw args when validation failed. */
	args: Record<string, unknown>;
	/**
	 * Passive context returned by `beforeToolCall`. Committed after the batch
	 * settles only when the call's final result is not an error, so a call the
	 * tool's own approval gate denies (or that otherwise fails) injects nothing.
	 */
	additionalContext?: string;
	/** Transformed args shared by final reconciliation and eventual dispatch. */
	rewrittenArgs?: Record<string, unknown>;
	/** Transform failure retained for execution's scheduled error result. */
	transformError?: { error: unknown };
	validationErrorMessage?: string;
	blocked?: boolean;
	blockReason?: string;
	prepareError?: unknown;
}

/**
 * Prepare results computed in the stream-done branch (before `message_start`/
 * `message_end`) so a `beforeToolCall` args revision is baked into the message
 * every consumer snapshots. `executeToolCalls` consumes them; a message that
 * bypassed the streamed path (e.g. Harmony-recovered) is prepared at dispatch
 * time instead.
 */
const preparedDispatchByMessage = new WeakMap<AssistantMessage, Map<string, PreparedToolCall>>();

function resolveToolForCall(
	tools: AgentTool<any>[] | undefined,
	toolCall: AgentToolCall,
	resolveFallbackTool: AgentLoopConfig["resolveFallbackTool"],
): AgentTool<any> | undefined {
	// Tools emitted via OpenAI's custom-tool path (e.g. `apply_patch` on GPT-5)
	// come back under their wire-level name, which may differ from the
	// harness-internal `name`. Match on either, preferring `name` for
	// determinism if both somehow collide.
	return (
		tools?.find(t => t.name === toolCall.name) ??
		tools?.find(t => t.customWireName !== undefined && t.customWireName === toolCall.name) ??
		// Not in the advertised set: let the host route tools reached through a
		// side transport (e.g. mounted tool commands run through `bash`) called
		// by their top-level name. It receives the snapshot searched above, never
		// the agent's live tools, so a mid-stream roster change cannot widen what
		// this request can reach.
		resolveFallbackTool?.(toolCall.name, tools ?? [])
	);
}

/** Shortest suggestable segment; below this the match is noise (`id`, `to`). */
const MIN_TOOL_NAME_SUGGESTION_SEGMENT = 3;
/** Cap on names listed for an ambiguous miss, so the error stays readable. */
const MAX_TOOL_NAME_SUGGESTIONS = 3;

/**
 * Tool names sharing a trailing `_`-delimited segment with `name`.
 *
 * A model that mis-transcribes a long opaque tool name reliably keeps the
 * trailing verb — that segment is the only part carrying meaning, while any
 * leading id segments are high-entropy and mnemonic-free. Matching on it turns
 * an otherwise dead `not found` into a self-correcting one.
 *
 * Both the last `__` and last `_` boundary are tried, so a name that lost only
 * its separator (`…__resolve_library_id`) and one that lost a whole id segment
 * (`…__read`) both recover. `fallbackNames` adds targets the host can route but
 * never advertises (tools reached only as mounted tool commands through
 * `bash`); without them a corrupted command name is the one miss with nothing
 * to suggest, because the capability exists in the session yet appears in no
 * advertised name. Purely advisory: this only
 * builds an error string and never selects a tool, so dispatch semantics are
 * unchanged.
 */
function suggestToolNames(
	name: string,
	tools: ReadonlyArray<Pick<AgentTool, "name" | "customWireName">> | undefined,
	fallbackNames?: Iterable<string>,
): string[] {
	const candidates: string[] = [];
	for (const tool of tools ?? []) {
		candidates.push(tool.name);
		if (tool.customWireName !== undefined) candidates.push(tool.customWireName);
	}
	// Devices rank after the advertised set: when one verb matches both, the
	// tool the model was actually offered is the better guess.
	if (fallbackNames !== undefined) for (const fallbackName of fallbackNames) candidates.push(fallbackName);
	if (candidates.length === 0) return [];
	const segments: string[] = [];
	for (const boundary of ["__", "_"]) {
		const idx = name.lastIndexOf(boundary);
		if (idx < 0) continue;
		const segment = name.slice(idx + boundary.length);
		if (segment.length >= MIN_TOOL_NAME_SUGGESTION_SEGMENT && !segments.includes(segment)) segments.push(segment);
	}
	if (segments.length === 0) return [];
	// Longest tail first. A distinctive `__` tail (`resolve_library_get`) is a
	// far stronger signal than the generic `_` tail it contains (`get`), and the
	// caller truncates the list — so the strongest match has to sort ahead of
	// however many tools happen to share the weak one.
	segments.sort((a, b) => b.length - a.length);
	const matches: string[] = [];
	for (const segment of segments) {
		for (const candidate of candidates) {
			if (candidate === name || matches.includes(candidate)) continue;
			if (candidate === segment || candidate.endsWith(`_${segment}`)) matches.push(candidate);
		}
	}
	return matches;
}

/**
 * `Tool <name> not found`, plus a suggestion when the session holds a plausible
 * intended target. Exact wording is not a contract; the model reads it.
 */
function formatToolNotFoundMessage(
	name: string,
	tools: ReadonlyArray<Pick<AgentTool, "name" | "customWireName">> | undefined,
	fallbackNames?: Iterable<string>,
): string {
	const suggestions = suggestToolNames(name, tools, fallbackNames);
	if (suggestions.length === 0) return `Tool ${name} not found`;
	if (suggestions.length === 1) return `Tool ${name} not found. Did you mean ${suggestions[0]}?`;
	return `Tool ${name} not found. Closest available: ${suggestions.slice(0, MAX_TOOL_NAME_SUGGESTIONS).join(", ")}`;
}

/**
 * Enforce the invariant every downstream matcher keys on: `toolCall.id` is
 * unique and non-empty across the whole run — not just within one assistant
 * message. Providers can deliver a reused id (wire length truncation, Responses
 * `callId|itemId` composite collapse) or an id that never materialized (`""`) —
 * the same occurrences the replay pipeline repairs or drops
 * (`deduplicateToolCallIds` / `sanitizeMalformedToolCalls`). Id-keyed per-call
 * state — the prepare map below, every UI and persistence matcher — would
 * otherwise merge sibling calls: the later call's prepared entry overwrites the
 * earlier's, both calls execute the sibling's payload, and colliding result ids
 * merge or drop one sibling's output in every consumer. Message-scope
 * uniqueness is not enough for the session-wide consumers
 * (`formatSessionHistoryMarkdown`'s last-entry-wins map, the advisor delta
 * split, `EventController.#toolTimelineComponents`, persistence keys): a second
 * assistant turn whose ids never materialized used to re-mint `call_1`,
 * `call_2`, … and re-derive the same `_dup` suffixes, so those consumers merged
 * the cross-turn collisions. Every id kept or minted here is therefore claimed
 * in the run-scoped registry (`toolCallIdsDispatchedUnder`) and every candidate
 * is generated until unused at run scope. Never-materialized is the sanitizer's
 * trim test (`isMalformedToolCallId`): a whitespace-only id is minted like an
 * empty one, never kept — it would be dropped from provider replay together
 * with its result, the live/replay divergence this repair exists to close.
 * Cursor server-resolved blocks are never re-keyed (the provider correlates
 * their results out-of-band under its own ids) but their ids still join the
 * registry so no minted candidate collides with one. Idempotent: the message is
 * marked repaired and re-entry is a no-op, so the Harmony path can repair
 * before its snapshots while the dispatch-time prepare sees the already-minted
 * ids and leaves them alone.
 */
const kToolCallIdsRepaired = Symbol("agent-loop.toolCallIdsRepaired");

/** Assistant message optionally carrying the {@link kToolCallIdsRepaired} mark. */
type ToolCallIdsRepairedCarrier = AssistantMessage & { [kToolCallIdsRepaired]?: true };

/**
 * Run-scoped registry of every tool-call id {@link ensureUniqueToolCallIds} has
 * kept, minted, or seen on a server-resolved block under one
 * {@link AgentContext}. Keyed by the dispatch context (the same object every
 * `prepareToolCallDispatch` receives) so the uniqueness window spans every
 * assistant turn of the run rather than resetting per message. Each run gets a
 * fresh loop context, so minted ids use the process-unique `mintToolCallId`.
 */
const dispatchedToolCallIdsByContext = new WeakMap<AgentContext, Set<string>>();

function toolCallIdsDispatchedUnder(context: AgentContext): Set<string> {
	let dispatched = dispatchedToolCallIdsByContext.get(context);
	if (!dispatched) {
		dispatched = new Set();
		dispatchedToolCallIdsByContext.set(context, dispatched);
	}
	return dispatched;
}

function ensureUniqueToolCallIds(message: ToolCallIdsRepairedCarrier, dispatchedIds: Set<string>): void {
	if (message[kToolCallIdsRepaired] === true) return;
	const content = message.content;
	const reserved = new Set<string>();
	for (const block of content) {
		if (block.type === "toolCall" && block.id) reserved.add(block.id);
	}
	const seen = new Set<string>();
	for (const block of content) {
		if (block.type !== "toolCall") continue;
		if ((block as CursorExecResolvedCarrier)[kCursorExecResolved] === true) {
			if (block.id?.trim()) dispatchedIds.add(block.id);
			continue;
		}
		if (block.id?.trim() && !seen.has(block.id) && !dispatchedIds.has(block.id)) {
			seen.add(block.id);
			dispatchedIds.add(block.id);
			continue;
		}
		let candidate: string;
		if (block.id?.trim()) {
			let suffix = 1;
			candidate = appendDuplicateSuffix(block.id, `_dup${suffix}`, MAX_TOOL_CALL_ID_LENGTH);
			while (seen.has(candidate) || reserved.has(candidate) || dispatchedIds.has(candidate)) {
				suffix += 1;
				candidate = appendDuplicateSuffix(block.id, `_dup${suffix}`, MAX_TOOL_CALL_ID_LENGTH);
			}
		} else {
			// Process-unique minter: a per-run counter would re-mint `call_1` in
			// every run and collide with earlier runs' calls in session history.
			do {
				candidate = mintToolCallId();
			} while (seen.has(candidate) || reserved.has(candidate) || dispatchedIds.has(candidate));
		}
		block.id = candidate;
		seen.add(candidate);
		dispatchedIds.add(candidate);
	}
	message[kToolCallIdsRepaired] = true;
}

/**
 * Pre-dispatch phase for every pending tool call on `assistantMessage`, run in
 * call order: tool-call id repair, intent extraction, argument validation, and
 * the `beforeToolCall` hook. A hook `args` revision is revalidated against the
 * tool schema and written back to `toolCall.arguments`; run before
 * `message_start`/`message_end` (the streamed path) that makes the revision the
 * single source of truth — history, execution events, persistence, provider
 * replay, concurrency scheduling, and `tool.execute` all agree. Id repair in
 * {@link ensureUniqueToolCallIds} follows the same rule. Failures are recorded
 * per call and surfaced by `executeToolCalls` at the record's scheduled slot.
 */
async function prepareToolCallDispatch(
	assistantMessage: AssistantMessage,
	context: AgentContext,
	config: AgentLoopConfig,
	owner: AgentOperationOwner,
	signal: AbortSignal | undefined,
): Promise<Map<string, PreparedToolCall>> {
	const { resolveFallbackTool, suggestFallbackToolNames, intentTracing, beforeToolCall } = config;
	// Unique, non-empty ids first: everything below and every consumer of this
	// message keys per-call state on `toolCall.id`.
	ensureUniqueToolCallIds(assistantMessage, toolCallIdsDispatchedUnder(context));
	const prepared = new Map<string, PreparedToolCall>();
	for (const toolCall of assistantMessage.content) {
		if (toolCall.type !== "toolCall") continue;
		if ((toolCall as CursorExecResolvedCarrier)[kCursorExecResolved] === true) continue;
		if (!owner.canStart()) break;
		const tool = resolveToolForCall(context.tools, toolCall, resolveFallbackTool);
		// A host fallback accepts aliases (`recal`, a mis-separated MCP name)
		// that providers reject when replayed as a function-call name.
		// Record the call under the resolved tool's canonical name so history,
		// persistence, and replay agree; custom-wire calls keep their wire name.
		if (tool && toolCall.name !== tool.name && toolCall.name !== tool.customWireName) {
			toolCall.name = tool.name;
		}
		const entry: PreparedToolCall = { tool, args: toolCall.arguments as Record<string, unknown> };
		prepared.set(toolCall.id, entry);
		let argsForExecution = toolCall.arguments as Record<string, unknown>;
		if (intentTracing) {
			// A schema-owned `i` is a tool argument, never a harness intent.
			const ownsIntent = tool !== undefined && schemaDefinesProperty(toolWireSchema(tool), INTENT_FIELD);
			const { intent, strippedArgs } = ownsIntent
				? { intent: undefined, strippedArgs: argsForExecution }
				: extractIntent(toolCall.arguments);
			argsForExecution = strippedArgs;
			if (intent) {
				toolCall.intent = intent;
			} else if (typeof tool?.intent === "function") {
				try {
					const derived = tool.intent(strippedArgs as never)?.trim();
					if (derived) {
						toolCall.intent = derived;
					}
				} catch {
					// intent function must never break tool execution
				}
			}
		}
		const validate = (args: Record<string, unknown>): Record<string, unknown> | undefined => {
			try {
				if (!tool) {
					throw new Error(formatToolNotFoundMessage(toolCall.name, context.tools, suggestFallbackToolNames?.()));
				}
				return validateAgentToolArguments(tool, { ...toolCall, arguments: args });
			} catch (validationError) {
				const parseFailed = "__parseError" in args;
				entry.args = parseFailed ? { __parseError: args.__parseError } : args;
				entry.validationErrorMessage =
					validationError instanceof Error ? validationError.message : String(validationError);
				return undefined;
			}
		};
		const observableArgs = validate(argsForExecution);
		if (observableArgs === undefined) continue;
		entry.args = observableArgs;
		if (!beforeToolCall || !tool) continue;
		if (!owner.canStart()) break;
		let beforeResult: BeforeToolCallResult | undefined;
		try {
			beforeResult = await beforeToolCall(
				{ assistantMessage, toolCall, tool, args: observableArgs, context },
				signal,
			);
		} catch (e) {
			// Contract: a throwing hook surfaces as a tool-error result without
			// aborting the batch — rethrown inside the execution span in runTool.
			entry.prepareError = e;
			continue;
		}
		if (beforeResult?.block) {
			entry.blocked = true;
			entry.blockReason = beforeResult.reason;
			continue;
		}
		if (isNonBlankContext(beforeResult?.additionalContext)) {
			entry.additionalContext = beforeResult.additionalContext;
		}
		if (beforeResult?.args !== undefined) {
			// Revalidate: a hook revision is untrusted input to the tool schema.
			const revised = validate(beforeResult.args);
			if (revised === undefined) continue;
			// Bake the revision into the message itself. On the streamed path this
			// precedes every consumer snapshot, so there is exactly one version of
			// the call anywhere downstream.
			toolCall.arguments = beforeResult.args;
			entry.args = revised;
		}
	}
	return prepared;
}

/**
 * Final calls that can still reach tool execution after pre-dispatch policy.
 * Omitting a call is deliberate: reconciliation discards its direct candidate
 * and streamed children before final admission can release deferred work.
 */
function rewrittenArgumentsForDispatch(
	prepared: PreparedToolCall,
	toolCall: AgentToolCall,
	transformToolCallArguments: AgentLoopConfig["transformToolCallArguments"],
): Record<string, unknown> | undefined {
	if (prepared.transformError !== undefined) return undefined;
	if (prepared.rewrittenArgs !== undefined) return prepared.rewrittenArgs;
	try {
		const args = transformToolCallArguments
			? transformToolCallArguments(prepared.args, toolCall.name)
			: prepared.args;
		prepared.rewrittenArgs = args;
		return args;
	} catch (error) {
		prepared.transformError = { error };
		return undefined;
	}
}

/**
 * The dispatchable final calls with their execution arguments, for stream
 * session reconciliation. The transform result is cached on the prepared call,
 * so dispatch reuses it and a stateful transform runs once per call.
 */
function speculativeFinalCalls(
	assistantMessage: AssistantMessage,
	preparedDispatch: ReadonlyMap<string, PreparedToolCall>,
	transformToolCallArguments: AgentLoopConfig["transformToolCallArguments"],
	owner: AgentOperationOwner,
): Map<string, AgentToolCall> {
	const calls = new Map<string, AgentToolCall>();
	for (const content of assistantMessage.content) {
		if (!owner.canStart()) break;
		if (content.type !== "toolCall" || (content as CursorExecResolvedCarrier)[kCursorExecResolved] === true) {
			continue;
		}
		const prepared = preparedDispatch.get(content.id);
		if (
			!prepared ||
			prepared.blocked ||
			prepared.prepareError !== undefined ||
			prepared.validationErrorMessage !== undefined
		) {
			continue;
		}
		const rewrittenArgs = rewrittenArgumentsForDispatch(prepared, content, transformToolCallArguments);
		if (rewrittenArgs === undefined) continue;
		calls.set(content.id, { ...content, arguments: rewrittenArgs });
	}
	return calls;
}

/**
 * Execute tool calls from an assistant message. Returns model-visible context
 * only after every result has settled, preserving assistant call order.
 *
 * `tool_execution_end` fires as each call settles so live UI updates promptly;
 * result `message_start`/`message_end` events (which append to agent state and
 * the persisted session) are held until every earlier call has a result, so
 * history always pairs results in call order regardless of completion order.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	config: AgentLoopConfig,
	owner: AgentOperationOwner,
	telemetry: AgentTelemetry | undefined,
	invokeAgentSpan: Span | undefined,
	// Steering the provider took off the queue during the response that emitted
	// this batch; it injects at this batch's boundary like queued steering.
	liveSteering: readonly AgentMessage[],
): Promise<{ toolResults: ToolResultMessage[]; additionalContext?: string; unresolvedToolCallIds: string[] }> {
	const tools = currentContext.tools;
	const {
		hasSteeringMessages,
		hasIrcInterrupts,
		hasBackgroundCompletions,
		hasQueuedAsides,
		interruptMode = "immediate",
		getToolContext,

		transformToolCallArguments,
		prepareToolExecutionArguments,
		transformToolResult,
		sanitizeToolText,
		resolveFallbackTool,
		suggestFallbackToolNames,
		afterToolCall,
	} = config;
	type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
	// Defensive: the outer loop already filters exec-resolved blocks before
	// deciding to invoke `executeToolCalls`, but skip them here too so the
	// guarantee lives with the code that would re-run the tool.
	const toolCalls = assistantMessage.content.filter(
		(c): c is ToolCallContent =>
			c.type === "toolCall" && (c as CursorExecResolvedCarrier)[kCursorExecResolved] !== true,
	);
	const emittedToolResults: ToolResultMessage[] = [];
	const toolCallInfos = toolCalls.map(call => ({ id: call.id, name: call.name }));
	const batchId = `${assistantMessage.timestamp ?? Date.now()}_${toolCalls[0]?.id ?? "batch"}`;
	// `interruptMode: "wait"` only spares side-effecting work from steering:
	// interruptible waits are always cut short, since a pure wait has nothing
	// to finish and would otherwise sit out its full window with a message
	// already queued. Peer IRC ignores it (see `checkAsideInterrupts`).
	const softInterrupts = interruptMode !== "wait";
	const steeringAbortController = new AbortController();
	const ircAbortController = new AbortController();
	// Cooperative channel: aborted when queued steering (or an interrupting
	// peer IRC) is detected mid-batch. Tools receive it via tool context
	// (`ctx.steeringSignal`) and MAY react — e.g. an auto-backgroundable bash
	// backgrounds itself so the message injects promptly — but it never kills
	// anything; ignoring it is always safe.
	const steeringSoftController = new AbortController();
	// Interruptible tools (pure waits: wait, vibe) observe steering +
	// external + IRC aborts. Every other tool sees ONLY the external signal:
	// neither queued steering nor a peer IRC ever hard-kills a partially
	// side-effecting foreground tool (e.g. `bash`) — those get the cooperative
	// `steeringSignal` above, and the message injects at the next boundary.
	const nonInterruptibleSignal: AbortSignal = signal ?? new AbortController().signal;
	const interruptibleSignal: AbortSignal = signal
		? AbortSignal.any([signal, steeringAbortController.signal, ircAbortController.signal])
		: AbortSignal.any([steeringAbortController.signal, ircAbortController.signal]);
	const interruptState: { triggered: boolean; source?: AsideInterruptSource } = { triggered: false };

	// Streamed messages were prepared (validation + `beforeToolCall`) before
	// `message_end`, so hook revisions are already part of the message; anything
	// that bypassed the streamed path is prepared here instead.
	const preparedDispatch =
		preparedDispatchByMessage.get(assistantMessage) ??
		(await prepareToolCallDispatch(assistantMessage, currentContext, config, owner, signal));
	const speculationCoordinator = SpeculativeOperationCoordinator.take(assistantMessage);

	const records = toolCalls.map(toolCall => {
		const prepared = preparedDispatch.get(toolCall.id) ?? {
			tool: resolveToolForCall(tools, toolCall, resolveFallbackTool),
			args: toolCall.arguments as Record<string, unknown>,
		};
		const { tool, args } = prepared;
		const interruptibleMode = tool?.interruptible;
		let interruptible = false;
		if (typeof interruptibleMode === "function") {
			try {
				// Resolved from the prepared (possibly hook-revised) args so an
				// argument-dependent policy governs the call that actually runs.
				interruptible = interruptibleMode(args);
			} catch {
				// Resolver failures default to preserving the tool's outcome.
				interruptible = false;
			}
		} else {
			interruptible = interruptibleMode === true;
		}
		return {
			toolCall,
			tool,
			args,
			interruptible,
			handlesToolInterrupt: interruptible && tool?.handlesToolInterrupt === true,
			signal: interruptible ? interruptibleSignal : nonInterruptibleSignal,
			started: false,
			result: undefined as AgentToolResult<any> | undefined,
			isError: false,
			skipped: false,
			toolResultMessage: undefined as ToolResultMessage | undefined,
			resultEmitted: false,
			validationErrorMessage: prepared.validationErrorMessage,
			blocked: prepared.blocked === true,
			blockReason: prepared.blockReason,
			prepareError: prepared.prepareError,
			preparedContext: prepared.additionalContext,
			reportedContext: [] as string[],
			rewrittenArgs: prepared.rewrittenArgs,
			transformError: prepared.transformError,
		};
	});

	// Every call starts at once. A tool whose result depends on an earlier call's
	// effect waits for it through `ctx.toolCall.earlierSettled`; effects are
	// resolved from the prepared (possibly hook-revised) args — raw args only when
	// validation failed, and those records error out before executing.
	const earlierCalls: EarlierToolCall[] = records.map(record => ({
		id: record.toolCall.id,
		name: record.toolCall.name,
		tool: record.tool,
		args: record.args,
		effect: resolveToolEffect(record.tool, record.args),
	}));
	const settled = records.map(() => Promise.withResolvers<void>());
	const earlierSettled = (index: number, matches: (call: EarlierToolCall) => boolean): Promise<void> | undefined => {
		const waits: Promise<void>[] = [];
		for (let earlier = 0; earlier < index; earlier++) {
			if (matches(earlierCalls[earlier])) waits.push(settled[earlier].promise);
		}
		return waits.length === 0 ? undefined : Promise.all(waits).then(() => undefined);
	};

	// Derive batch readiness from existing dispatch records, not extra participants.
	const refreshPauseState = (): void => {
		config.onPauseChange?.(
			agentPauseGate.paused &&
				!signal?.aborted &&
				records.some(record => !record.started && !record.skipped && !record.toolResultMessage) &&
				!records.some(record => record.started && !record.toolResultMessage),
		);
	};

	const isToolAborted = (record: (typeof records)[number]): boolean =>
		!owner.canStart() ||
		signal?.aborted === true ||
		(record.signal.aborted && !(record.handlesToolInterrupt && record.signal.reason === TOOL_INTERRUPT_ABORT_REASON));

	const checkAsideInterrupts = async (): Promise<void> => {
		// Asides only fire once: an interrupt already recorded on interruptState
		// must not re-abort, and (unlike steering) never re-consumes a queue.
		// A record that left the cooperative signal down (a completion, or a
		// steer in "wait" mode) is the exception: keep polling until a peer IRC
		// escalates.
		if (signal?.aborted) return;
		if (interruptState.triggered && steeringSoftController.signal.aborted) return;
		// Peer IRC, queued asides and background completions (finished jobs,
		// exited supervised processes) hard-abort interruptible waits only;
		// foreground tools keep running (no partial side effects).
		let source: AsideInterruptSource | undefined;
		if (hasIrcInterrupts && (await hasIrcInterrupts())) source = "irc";
		else if (!interruptState.triggered && hasQueuedAsides && (await hasQueuedAsides())) source = "aside";
		else if (!interruptState.triggered && hasBackgroundCompletions && (await hasBackgroundCompletions()))
			source = "background";
		if (!source) return;
		if (!interruptState.triggered) {
			interruptState.triggered = true;
			interruptState.source = source;
			ircAbortController.abort(TOOL_INTERRUPT_ABORT_REASON);
		}
		// Only an urgent aside raises the cooperative signal that makes
		// backgroundable foreground work (auto-background bash/eval) detach
		// itself. A peer waiting on an IRC is blocked on this batch; a finished
		// background job is not — its notice is an aside that injects at the
		// batch boundary either way. Detaching ordinary foreground work for it
		// also cascades: the freshly detached job's own completion re-triggers
		// this check for the next command, so millisecond-long commands chain
		// into separate background deliveries (#12869). `interruptMode` is the
		// user's steering preference and does not hold the peer back.
		if (source === "irc") steeringSoftController.abort("irc");
	};

	const checkSteering = async (): Promise<void> => {
		// `signal` (external/user abort) is checked separately from the internal
		// abort controllers: once the run is externally aborted it is unwinding
		// and the interrupt would be redundant.
		if (signal?.aborted) return;
		// Mid-batch steering detection must be non-consuming. If a direct
		// integration only provides getSteeringMessages(), the queue drains at the
		// injection boundary below; polling it here would strand or drop messages.
		let steeringQueued = false;
		let steeringSource: SteeringInterruptSource | undefined;
		if (liveSteering.length > 0) {
			steeringQueued = true;
			steeringSource = steeringQueueState(liveSteering).source;
		} else if (hasSteeringMessages) {
			const queuedState = await hasSteeringMessages();
			if (typeof queuedState === "boolean") {
				steeringQueued = queuedState;
				steeringSource = queuedState ? "user" : undefined;
			} else {
				const state: SteeringQueueState = queuedState;
				steeringQueued = state.queued;
				steeringSource = state.source ?? (state.queued ? "unknown" : undefined);
			}
		}
		if (steeringQueued) {
			// Queued steering hard-aborts only interruptible waits and (unless
			// interruptMode is "wait") raises the cooperative soft signal for
			// everything else: the boundary dequeue
			// below injects the message as soon as running tools finish (or
			// background themselves). Not-yet-started interruptible tools are
			// skipped unless they can drain the queued wake. Idempotent — a
			// second steer poll after the abort is a no-op.
			if (!steeringAbortController.signal.aborted) {
				interruptState.triggered = true;
				interruptState.source = steeringSource ?? "unknown";
				steeringAbortController.abort(TOOL_INTERRUPT_ABORT_REASON);
				if (softInterrupts) steeringSoftController.abort(interruptState.source);
			}
			// A steer in "wait" mode leaves foreground tools running; a peer IRC still escalates.
			if (softInterrupts) return;
		}
		await checkAsideInterrupts();
	};

	// Index of the first record whose result message has not been emitted yet.
	let nextResultIndex = 0;
	const flushResultMessages = (): void => {
		for (; nextResultIndex < records.length; nextResultIndex++) {
			const message = records[nextResultIndex].toolResultMessage;
			if (!message) return;
			emittedToolResults.push(message);
			stream.push({ type: "message_start", message });
			stream.push({ type: "message_end", message });
		}
	};

	const emitToolResult = (record: (typeof records)[number], result: AgentToolResult<any>, isError: boolean): void => {
		if (record.resultEmitted) return;
		const { toolCall } = record;
		if (!record.started) {
			stream.push({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: record.args,
				intent: toolCall.intent,
			});
		}
		stream.push({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			result,
			isError,
		});

		const toolResultMessage: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: result.content,
			details: result.details,
			providerMetadata: result.providerMetadata,
			isError,
			...(result.useless && !isError ? { useless: true } : {}),
			...(result.noop && !isError ? { noop: true } : {}),
			timestamp: Date.now(),
		};
		record.result = result;
		record.isError = isError;
		record.toolResultMessage = toolResultMessage;
		record.resultEmitted = true;
		flushResultMessages();
	};

	const runTool = async (record: (typeof records)[number], index: number): Promise<void> => {
		// An interrupt already pending when the batch starts (live steering)
		// preempts interruptible tools, except receivers that drain the wake
		// with an already-aborted signal. Non-interruptible work is never
		// skipped, whatever the source: the expensive part — generating the
		// call — is already paid, the tool itself is cheap, and a skip only
		// makes the model re-emit the same call after the steer lands (#10439).
		// The same guarantee keeps a batched `todo`/`write` waiting on an
		// aborted wait alive (#7493) and lets a subagent's already-emitted
		// terminal `yield` commit when the parent steers mid-stream (#10645).
		// The steer still injects at the batch boundary; the cooperative soft
		// signal lets long-running tools step aside on their own.
		if (interruptState.triggered && record.interruptible && !record.handlesToolInterrupt) {
			// Skip both span emission and the collector orphan record here. The
			// tail sweep below (after `Promise.allSettled`) is the single path
			// that handles "no result message was produced" — it calls
			// `recordSkippedTool` and `emitToolResult` once per record, so any
			// work we did here would double-count.
			record.skipped = true;
			return;
		}
		// Park before starting this tool while the process-wide pause gate is
		// engaged. Tools already executing are unaffected (pausing never aborts);
		// a batch interrupted mid-pause unwinds via the signal checks below.
		const pauseSignal = agentPauseGate.paused ? AbortSignal.any([record.signal, owner.signal]) : undefined;
		while (pauseSignal && agentPauseGate.paused && !pauseSignal.aborted) {
			refreshPauseState();
			await agentPauseGate.waitUntilResumed(pauseSignal);
		}
		config.onPauseChange?.(false);

		const { toolCall, tool } = record;
		const transformResult = (result: AgentToolResult<unknown>): AgentToolResult<unknown> =>
			transformToolResult ? transformToolResult(result, toolCall.name) : result;
		const abortedResult = (): AgentToolResult<unknown> =>
			transformResult(
				createToolSignalAbortedResult(
					signal?.aborted ? signal : record.signal.aborted ? record.signal : owner.signal,
				),
			);
		// Validation (and the beforeToolCall hook) ran in the prepare phase; a
		// failure recorded there surfaces here at the record's scheduled slot so
		// result emission keeps batch order.
		if (record.validationErrorMessage !== undefined) {
			emitToolResult(
				record,
				transformResult({
					content: [{ type: "text", text: record.validationErrorMessage }],
					details: { isError: true, error: record.validationErrorMessage },
				}),
				true,
			);
			return;
		}
		if (isToolAborted(record)) {
			record.skipped = true;
			recordSkippedTool(telemetry, {
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				status: "aborted",
			});
			emitToolResult(record, abortedResult(), true);
			return;
		}
		let transformFailure = record.transformError;
		if (transformFailure === undefined && !record.blocked && record.prepareError === undefined && tool) {
			try {
				record.args =
					record.rewrittenArgs ??
					(transformToolCallArguments ? transformToolCallArguments(record.args, toolCall.name) : record.args);
			} catch (error) {
				transformFailure = { error };
			}
		}
		const observableArgs = record.args;
		record.started = true;
		stream.push({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: observableArgs,
			intent: toolCall.intent,
		});

		const toolSpan = startExecuteToolSpan(telemetry, {
			tool,
			toolName: toolCall.name,
			toolCallId: toolCall.id,
			args: observableArgs,
			parent: invokeAgentSpan,
		});
		if (toolSpan && toolCall.intent) {
			toolSpan.setAttribute(OmpGenAIAttr.ToolCallIntent, toolCall.intent);
		}

		let result: AgentToolResult<any> = { content: [], details: {} };
		let isError = false;
		let caughtError: unknown;
		let completedToolExecution = false;
		let executionStarted = false;
		const abortBeforeToolExecution = (): boolean => {
			if (!isToolAborted(record)) return false;
			result = abortedResult();
			isError = true;
			return true;
		};

		await runInActiveSpan(toolSpan, async () => {
			try {
				if (!tool) {
					throw new Error(formatToolNotFoundMessage(toolCall.name, tools, suggestFallbackToolNames?.()));
				}
				if (abortBeforeToolExecution()) return;

				if (record.prepareError !== undefined) throw record.prepareError;
				if (record.blocked) {
					throw new ToolCallBlockedError(record.blockReason);
				}
				if (transformFailure !== undefined) throw transformFailure.error;
				// A transform can cancel the external run after
				// a queued wake already fixed the combined signal's reason.
				if (abortBeforeToolExecution()) return;

				// The cooperative steering signal and the passive-context sink
				// ride the loop-owned ToolCallContext (surfacing as
				// `ctx.toolCall.*`); the host surfaces the sink on the context it
				// builds, and the loop hands that object to the tool untouched.
				// Wrapper-dispatched nested calls (for example a `bash` call
				// running a mounted tool command) inherit the context, so their
				// passive hook context joins this root call at the batch boundary.
				const toolContext = getToolContext?.({
					batchId,
					index,
					total: toolCalls.length,
					toolCalls: toolCallInfos,
					earlierSettled: matches => earlierSettled(index, matches),
					steeringSignal: steeringSoftController.signal,
					detachSignal: config.detachSignal,
					providerMetadata: toolCall.providerMetadata,
					addAdditionalContext: context => {
						if (isNonBlankContext(context)) record.reportedContext.push(context);
					},
				});
				// The tool adopts its stream session's work through its own
				// bookkeeping; whatever it left uncommitted is discarded below.
				const streamSession = speculationCoordinator?.takeStreamSession(toolCall.id);
				let rawResult: unknown;
				try {
					if (abortBeforeToolExecution()) return;
					// Keep expanded secrets out of dispatch records and observer callbacks.
					const privateArgs = prepareToolExecutionArguments
						? prepareToolExecutionArguments(observableArgs, toolCall.name, tool)
						: observableArgs;
					if (abortBeforeToolExecution()) return;
					executionStarted = true;
					rawResult = await tool.execute(
						toolCall.id,
						privateArgs,
						record.signal,
						partialResult => {
							const event: Extract<AgentEvent, { type: "tool_execution_update" }> = {
								type: "tool_execution_update",
								toolCallId: toolCall.id,
								toolName: toolCall.name,
								args: observableArgs,
								partialResult: transformResult(coerceToolResult(partialResult).result),
							};
							if (stream.done) config.onDetachedToolUpdate?.(event);
							else stream.push(event);
						},
						toolContext,
					);
				} finally {
					await streamSession?.discard("outer tool completed without committing stream speculation");
				}
				completedToolExecution = true;
				const coerced = coerceToolResult(rawResult);
				result = transformResult(coerced.result);
				if (coerced.malformed || result.isError) isError = true;
			} catch (e) {
				caughtError = e;
				result = transformResult({
					content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
					details: {},
					isError: true,
				});
				isError = true;
			}

			if (afterToolCall && (!record.signal.aborted || completedToolExecution)) {
				try {
					const after = await afterToolCall(
						{
							assistantMessage,
							toolCall,
							args: observableArgs,
							result,
							isError,
							context: currentContext,
						},
						record.signal,
					);
					if (after) {
						// Re-normalize the post-hook result: `afterToolCall` is untyped user/extension
						// code and may return malformed `content` (non-array / invalid blocks), which
						// would otherwise be persisted verbatim and corrupt the session — the same
						// hazard `coerceToolResult` guards on the execute path.
						const coerced = coerceToolResult({
							content: after.content ?? result.content,
							details: after.details ?? result.details,
							isError: after.isError ?? result.isError,
							providerMetadata: after.providerMetadata ?? result.providerMetadata,
							useless: after.useless ?? result.useless,
							noop: result.noop,
						});
						result = coerced.result;
						isError = coerced.malformed || (after.isError ?? isError);
						if (isNonBlankContext(after.additionalContext)) {
							record.reportedContext.push(after.additionalContext);
						}
					}
					result = transformResult(result);
				} catch (e) {
					caughtError = e;
					result = transformResult({
						content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
						details: {},
						isError: true,
					});
					isError = true;
				}
			}
		});

		const interrupted = interruptState.triggered;
		const perToolAborted = record.signal.aborted;
		const abortedDuringExecution = perToolAborted && isError && !completedToolExecution;
		if (record.interruptible && interrupted && abortedDuringExecution && !signal?.aborted) {
			// Queued steering/asides abort only interruptible tools. An external
			// user abort takes priority even if a queued interrupt fixed the
			// combined signal's reason first; keep the actual cancellation error.
			record.skipped = true;
			emitToolResult(
				record,
				transformResult(createSkippedToolResult(interruptState.source, executionStarted)),
				true,
			);
		} else {
			// A tool that finished before the interrupt landed (`completedToolExecution`)
			// keeps its real result even if its signal aborted around completion:
			// the model must see the work it actually performed (#4752).
			// Non-interruptible tools also retain errors from external user aborts.
			emitToolResult(record, result, isError);
		}

		const firstTextBlock = result.content?.[0];
		const errorMessageForSpan =
			caughtError === undefined && isError && firstTextBlock?.type === "text" ? firstTextBlock.text : undefined;
		const status = abortedDuringExecution
			? "aborted"
			: caughtError instanceof ToolCallBlockedError
				? "blocked"
				: isError
					? "error"
					: "ok";
		finishExecuteToolSpan(telemetry, toolSpan, {
			result,
			isError,
			status,
			errorMessage: errorMessageForSpan,
			errorObject: caughtError,
			sanitizeText: sanitizeToolText,
			toolCallId: toolCall.id,
			toolName: toolCall.name,
		});

		// Best-effort steering probe: its own failure is surfaced by the
		// dedicated watch path (which guards the identical call), so a rejecting
		// host `hasSteeringMessages`/`hasIrcInterrupts` callback must not reject
		// this task: it fires after the tool already ran and produced its result.
		await checkSteering().catch(() => undefined);
	};

	const tasks: Promise<void>[] = [];

	// While tool calls are in flight, queued steering or interrupting IRC would
	// otherwise wait out the tools' own window. Poll only non-consuming queues:
	// detection hard-aborts interruptible waits (running or not yet started),
	// and steering/IRC additionally soft-signal cooperative tools
	// (auto-background bash), so the boundary dequeue below injects the message
	// promptly. In "wait" mode steering needs the watch only for a batch holding
	// an interruptible wait, but peer IRC escalates in either mode;
	// checkSteering is idempotent (no-op once triggered).
	const hasAsidePeek =
		hasIrcInterrupts !== undefined || hasBackgroundCompletions !== undefined || hasQueuedAsides !== undefined;
	const watchSteeringWhileRunning =
		(softInterrupts || hasIrcInterrupts !== undefined || records.some(record => record.interruptible)) &&
		(hasSteeringMessages !== undefined || hasAsidePeek);
	// Live-taken steering is already pending: interrupt before any call starts
	// so interruptible tools skip or drain the queued wake without blocking.
	if (liveSteering.length > 0) await checkSteering();
	const eventDrivenSteeringWatch =
		watchSteeringWhileRunning && config.waitForSteeringMessages !== undefined && hasSteeringMessages !== undefined;
	const steeringWatchAbortController = new AbortController();
	const steeringWatchSignal = signal
		? AbortSignal.any([signal, steeringWatchAbortController.signal])
		: steeringWatchAbortController.signal;
	// Race every wait against one local abort promise. The callback contract does
	// not require an implementation to observe the signal, and one that resolves
	// only on the next queue event would otherwise never settle once the batch
	// finishes, so awaiting it during teardown would hang a batch with no steer.
	const { promise: watchAborted, resolve: resolveWatchAbort } = Promise.withResolvers<void>();
	if (steeringWatchSignal.aborted) {
		resolveWatchAbort();
	} else {
		steeringWatchSignal.addEventListener("abort", () => resolveWatchAbort(), { once: true });
	}
	const watchAbortedFalse = watchAborted.then(() => false);
	const steeringWatchPromise = eventDrivenSteeringWatch
		? (async (): Promise<void> => {
				while (!steeringWatchSignal.aborted) {
					// Subscribe before checking queue state. This closes the edge
					// race where a steer arrives after a check but before listener
					// registration: the subsequent check observes queued state,
					// while later arrivals resolve this already-installed wait.
					const steeringQueued = config.waitForSteeringMessages?.(steeringWatchSignal).then(
						() => true,
						() => false,
					);
					const steeringChecked = checkSteering().then(
						() => true,
						() => false,
					);
					if (!(await Promise.race([steeringChecked, watchAbortedFalse]))) return;
					// Stop once nothing is left to escalate: the cooperative signal
					// is up, or (without soft interrupts) the waits are cut. A
					// completion-only trigger leaves the soft signal down, so keep
					// watching: a genuine steer arriving afterwards must still
					// reach foreground tools.
					if (
						steeringWatchSignal.aborted ||
						steeringSoftController.signal.aborted ||
						(!softInterrupts && interruptState.triggered)
					)
						return;
					if (!(await Promise.race([steeringQueued, watchAbortedFalse]))) return;
				}
			})()
		: undefined;
	// The host detaching tools ahead of an abort raises the cooperative signal
	// in either interruptMode; tools see it before the abort that follows.
	const detachSignal = config.detachSignal;
	const onDetach = (): void => steeringSoftController.abort("user");
	if (detachSignal?.aborted) onDetach();
	else detachSignal?.addEventListener("abort", onDetach, { once: true });
	// IRC interrupt records and background completions live in session-owned
	// queues with no wake callback. Keep the timer fallback when either peek is
	// present; system steering uses the event-driven path above and does not poll.
	const steeringWatchTimer =
		watchSteeringWhileRunning && (!eventDrivenSteeringWatch || hasAsidePeek)
			? setInterval(
					() => void (eventDrivenSteeringWatch ? checkAsideInterrupts() : checkSteering()),
					STEERING_INTERRUPT_POLL_MS,
				)
			: undefined;
	for (let index = 0; index < records.length; index++) {
		tasks.push(
			runTool(records[index], index).finally(() => {
				settled[index].resolve();
				refreshPauseState();
			}),
		);
	}
	try {
		await Promise.allSettled(tasks);
	} finally {
		try {
			config.onPauseChange?.(false);
		} finally {
			steeringWatchAbortController.abort();
			await steeringWatchPromise?.catch(() => undefined);
			clearInterval(steeringWatchTimer);
			detachSignal?.removeEventListener("abort", onDetach);
		}
	}

	for (const record of records) {
		if (!record.toolResultMessage) {
			record.skipped = true;
			recordSkippedTool(telemetry, {
				toolCallId: record.toolCall.id,
				toolName: record.toolCall.name,
				status: "skipped",
			});
			const result = createSkippedToolResult(interruptState.source, false);
			emitToolResult(record, transformToolResult?.(result, record.toolCall.name) ?? result, true);
		}
	}
	await speculationCoordinator?.close("outer tool call was not dispatched");

	// Skipped calls never ran. Hook-prepared context also requires a non-error
	// final result; context the tool itself reported during execution stands.
	// Within a call, tool-reported context (including nested tool command
	// dispatch) precedes the hook's: wrappers release hook context only after
	// the call succeeds, so this is the one order every dispatch path can produce.
	const contextPieces: string[] = [];
	for (const record of records) {
		if (record.skipped) continue;
		for (const text of record.reportedContext) contextPieces.push(sanitizeToolText?.(text) ?? text);
		if (!record.toolResultMessage?.isError && record.preparedContext !== undefined) {
			const text = record.preparedContext;
			contextPieces.push(sanitizeToolText?.(text) ?? text);
		}
	}
	const additionalContext = joinAdditionalContext(contextPieces);
	return {
		toolResults: emittedToolResults,
		...(additionalContext !== undefined ? { additionalContext } : {}),
		unresolvedToolCallIds: records.filter(record => record.tool === undefined).map(record => record.toolCall.id),
	};
}

/**
 * Discriminator embedded in {@link AgentToolResult.details} and
 * {@link ToolResultMessage.details} for tool calls that were emitted by the
 * assistant but never actually invoked locally.
 *
 * The synthetic result exists only to preserve the tool_use / tool_result
 * pairing the provider API requires; no `tool.execute()` ran. UI, telemetry,
 * and history consumers can key on `__synthetic === true` to render or
 * classify these as "call emitted, not executed" instead of a real local
 * tool failure — the mislabeling this discriminator was introduced to fix
 * (#4321): a provider-side stream error after tool-call emission (e.g. Codex
 * websocket close) was surfaced by the CLI as if the local tool had failed.
 *
 * `source` names the state that prevented execution — either an assistant-side
 * turn termination (`assistant_stop_*`) or a mid-batch interrupt that skipped a
 * still-pending call to service queued steering/peer input (`interrupt_skipped`).
 * `upstreamError` is the provider-reported message when the turn ended with
 * `stopReason === "error"`.
 */
export interface SyntheticToolResultDetails {
	__synthetic: true;
	source:
		| "assistant_stop_aborted"
		| "assistant_stop_error"
		| "assistant_stop_skipped"
		| "assistant_stop_length"
		| "interrupt_skipped";
	executed: false;
	upstreamError?: string;
}

/**
 * Metadata for an interrupt-aborted call that entered `tool.execute()` but
 * threw before returning a usable result. It may have performed partial work.
 */
interface InterruptedToolResultDetails {
	__interrupted: true;
	source: "interrupt_skipped";
	execution: "started";
}

/**
 * Narrow an {@link AgentMessage} to a synthetic {@link ToolResultMessage} —
 * a tool_result emitted for a tool call the assistant never invoked (see
 * {@link SyntheticToolResultDetails}). Consumers use this to look past the
 * placeholder pairing back to the assistant turn that produced it, e.g.
 * `AgentSession.retry()` walking back over the synthetic results a
 * stalled/aborted mid-tool-call turn leaves behind.
 */
export function isSyntheticToolResultMessage(
	message: AgentMessage | undefined,
): message is ToolResultMessage<SyntheticToolResultDetails> {
	return (
		message?.role === "toolResult" &&
		(message.details as SyntheticToolResultDetails | undefined)?.__synthetic === true
	);
}

function syntheticDetailsFor(
	reason: "aborted" | "error" | "skipped" | "length",
	errorMessage: string | undefined,
): SyntheticToolResultDetails {
	const source: SyntheticToolResultDetails["source"] =
		reason === "aborted"
			? "assistant_stop_aborted"
			: reason === "error"
				? "assistant_stop_error"
				: reason === "length"
					? "assistant_stop_length"
					: "assistant_stop_skipped";
	return {
		__synthetic: true,
		source,
		executed: false,
		...(reason === "error" && errorMessage ? { upstreamError: errorMessage } : {}),
	};
}

/**
 * Create the persisted synthetic result for a tool call that was emitted by
 * the assistant but never invoked locally.
 */
export function createSyntheticToolResultMessage(
	toolCall: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	reason: "aborted" | "error" | "skipped" | "length",
	errorMessage?: string,
): ToolResultMessage<SyntheticToolResultDetails> {
	const message =
		reason === "aborted"
			? "Tool execution was aborted"
			: reason === "length"
				? "Tool call was not executed because the assistant hit its output token limit (stop_reason: length) before the arguments could complete; the recorded arguments are truncated and unsafe to run. Do NOT retry by re-emitting the same large payload — split the work into several smaller tool calls (e.g. for `write`/`edit`, write the first chunk then append the rest with subsequent `edit` insert ops, or break the file into multiple `write` targets)"
				: reason === "skipped"
					? "Tool call was not executed because the assistant ended its turn"
					: "Tool call was not executed because the provider stream ended with an error before the tool could run";
	const details = syntheticDetailsFor(reason, errorMessage);
	return {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: [{ type: "text", text: errorMessage ? `${message}: ${errorMessage}` : `${message}.` }],
		details,
		isError: true,
		timestamp: Date.now(),
	};
}

/** Append and account for a call that never executed, preserving any per-consumer append before telemetry. */
function appendUnexecutedToolResult(
	toolCall: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	context: AgentContext,
	config: AgentLoopConfig,
	telemetry: AgentTelemetry | undefined,
	reason: "aborted" | "error" | "skipped" | "length",
	errorMessage: string | undefined,
	status: "aborted" | "skipped" | "error",
	appendNewMessage?: (result: ToolResultMessage) => void,
): ToolResultMessage {
	const result = createAbortedToolResult(toolCall, stream, reason, errorMessage, config.transformToolResult);
	context.messages.push(result);
	appendNewMessage?.(result);
	// No execute_tool span starts for a placeholder result. Mirror the collector entry so the run's
	// tool counters and `coverage.toolsInvoked` reflect what the user saw on the wire.
	recordSkippedTool(telemetry, { toolCallId: toolCall.id, toolName: toolCall.name, status });
	return result;
}

/**
 * Create and emit a tool result for a tool call that was emitted by the
 * assistant but never invoked locally.
 */
function createAbortedToolResult(
	toolCall: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	reason: "aborted" | "error" | "skipped" | "length",
	errorMessage?: string,
	transformResult?: AgentLoopConfig["transformToolResult"],
): ToolResultMessage {
	const toolResultMessage = transformToolResultMessage(
		createSyntheticToolResultMessage(toolCall, reason, errorMessage),
		transformResult,
	);
	const result = { content: toolResultMessage.content, details: toolResultMessage.details };

	stream.push({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
		intent: toolCall.intent,
	});
	stream.push({
		type: "tool_execution_end",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		result,
		isError: true,
	});
	stream.push({ type: "message_start", message: toolResultMessage });
	stream.push({ type: "message_end", message: toolResultMessage });

	return toolResultMessage;
}

function createToolSignalAbortedResult(signal: AbortSignal): AgentToolResult<unknown> {
	const reason = abortReasonText(signal);
	return {
		content: [{ type: "text", text: `Tool was not executed because the run was aborted: ${reason}.` }],
		details: {},
	};
}

/** Origin of a mid-batch interrupt: queued steering, a peer IRC, a queued aside, or a background completion notice. */
type AsideInterruptSource = SteeringInterruptSource | "irc" | "aside" | "background";

function createSkippedToolResult(
	source: AsideInterruptSource | undefined,
	executionStarted: boolean,
): AgentToolResult<SyntheticToolResultDetails | InterruptedToolResultDetails> {
	let reason = "pending steering message";
	let blocker = "queued message";
	if (source === "user") {
		reason = "queued user message";
		blocker = "queued message";
	} else if (source === "agent") {
		reason = "pending parent steering message";
		blocker = "steering message";
	} else if (source === "system") {
		reason = "pending system advisory";
		blocker = "advisory";
	} else if (source === "irc") {
		reason = "pending peer interrupt";
		blocker = "interrupt";
	} else if (source === "aside") {
		reason = "a queued aside message";
		blocker = "aside";
	} else if (source === "background") {
		reason = "a queued background completion (job or supervised process)";
		blocker = "completion notice";
	}
	return {
		content: [
			{
				type: "text",
				text: `Skipped due to ${reason}. Do not count this skipped result as completed work or verification. After the ${blocker} is handled on the next step, retry the skipped tool if it is still needed.`,
			},
		],
		details: executionStarted
			? { __interrupted: true, source: "interrupt_skipped", execution: "started" }
			: { __synthetic: true, source: "interrupt_skipped", executed: false },
	};
}
