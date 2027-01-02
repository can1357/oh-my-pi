import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AudioContent,
	ImageContent,
	MessageAttribution,
	TextContent,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isRecord } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE, type RichTextPart } from "@oh-my-pi/pi-wire";
import type { BranchSummaryMessage, CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { OutputMeta } from "../../tools/output-meta-format";

// The transcript's own message roles, known to every AgentMessage switch.
declare module "@oh-my-pi/pi-agent-core" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		pythonExecution: PythonExecutionMessage;
		custom: CustomMessage;
		hookMessage: HookMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
		fileMention: FileMentionMessage;
	}
}

export const SKILL_PROMPT_MESSAGE_TYPE = "skill-prompt";

/**
 * Custom message type of a request a /btw side answer passed to the main agent (`<inject>`): the user's words,
 * delivered and attributed like their own steer, shown as `btw → main` rather than a user bubble.
 */
export const BTW_INJECT_MESSAGE_TYPE = "btw-inject";

export interface BtwInjectDetails {
	/** The subagent it went to; absent for main. */
	readonly agent?: string;
	/** The aside turn that sent it (`getBtwTurnKey`). A worker's messages are copies, so its card is found by this. */
	readonly turn?: string;
}

export const LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE = "lsp-late-diagnostic";

export const BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE = "background-tan-dispatch";

/** `customType` of both rows a finished `/tan` leaves in its owner's session; see {@link TanResultDetails}. */
export const TAN_RESULT_MESSAGE_TYPE = "tan-result";

export const PREWALK_PLAN_MESSAGE_TYPE = "prewalk-plan";

/** Custom message type for the transient Vibe mode directive. */
export const VIBE_MODE_CONTEXT_MESSAGE_TYPE = "vibe-mode-context";

/**
 * Custom message type for the transient plan mode rules (read-only working
 * tree). Injected per turn only while plan mode is on; never persisted, and
 * dropped from live history when plan mode ends so later turns do not obey a
 * lifted restriction (#20375).
 */
export const PLAN_MODE_CONTEXT_MESSAGE_TYPE = "plan-mode-context";

/** Fallback type for extension-injected messages that omit a custom type. */
export const DEFAULT_CUSTOM_MESSAGE_TYPE = "custom-message";

/** Custom message carrying a coding request delegated by the live voice model. */
export const LIVE_DELEGATION_MESSAGE_TYPE = "live-delegation";

/**
 * Hidden record, outside LLM context, that a TTSR rewind ended without its rerun: transcript replay closes the
 * turn on the rewound reply there, as the live `ttsr_rewind_cancelled` event does.
 */
export const TTSR_REWIND_CANCELLED_MESSAGE_TYPE = "ttsr-rewind-cancelled";

/** One finished turn of a live voice conversation; `assistant` is what the voice model said aloud. */
export interface LiveTurn {
	role: "user" | "assistant";
	text: string;
}

/** `details` of a `live-delegation` message; older persisted messages carry none. */
export interface LiveDelegationDetails {
	/** Server item id of the delegation. */
	delegationId: string;
	/** Voice turns since the previous delegation, oldest first, excluding the request itself. */
	conversation: LiveTurn[];
	/** Set when the request arrived while the coding agent was already running: it is steered into that run. */
	whileBusy?: boolean;
}

/** Session custom entry (outside LLM context) recording one finished voice turn: `{ role, text, delegationId? }`. */
export const LIVE_TRANSCRIPT_ENTRY_TYPE = "live-transcript";

/** The UI-only projection of a finished voice turn, never a coding-agent user or assistant message. */
export type LiveTranscriptMessage = CustomMessage<LiveTurn["role"]> & {
	customType: typeof LIVE_TRANSCRIPT_ENTRY_TYPE;
	content: string;
	display: true;
	excludeFromContext: true;
};

export function isLiveTranscriptMessage(message: AgentMessage): message is LiveTranscriptMessage {
	return (
		message.role === "custom" &&
		message.customType === LIVE_TRANSCRIPT_ENTRY_TYPE &&
		message.display === true &&
		message.excludeFromContext === true &&
		typeof message.content === "string" &&
		(message.details === "user" || message.details === "assistant")
	);
}

/** Session custom entry (outside LLM context) recording a live call's start or end: `{ event, voice, model, error? }`. */
export const LIVE_CALL_ENTRY_TYPE = "live-call";

/**
 * Custom type of the notice telling the coding agent that the live voice session ended. LLM conversion
 * places it before the first prompt the user writes after spoken requests; nothing saves it.
 */
export const LIVE_ENDED_MESSAGE_TYPE = "live-ended";

/** Content shape accepted for extension-injected messages. */
export type CustomMessageContent = string | (TextContent | ImageContent)[];

/** Custom-message fields an extension may set; `role` and `timestamp` are the session's. */
type CustomMessagePayloadField =
	| "customType"
	| "content"
	| "display"
	| "details"
	| "attribution"
	| "excludeFromContext";

/** Public input accepted by `pi.sendMessage` and `AgentSession.sendCustomMessage`. */
export type CustomMessagePayload<T = unknown> = string | Partial<Pick<CustomMessage<T>, CustomMessagePayloadField>>;

/** Custom message payload after applying runtime defaults. */
export type NormalizedCustomMessagePayload<T = unknown> = Pick<CustomMessage<T>, CustomMessagePayloadField>;

/** Details persisted on a `/tan` background-dispatch breadcrumb. */
export interface BackgroundTanDispatchDetails {
	jobId: string;
	/** The clone's agent id: the name its rows, its tray card and its receipt show. */
	agentId: string;
	work: string;
	/** Forked clone session file, named `<agentId>.jsonl`; the Agent Hub reads its transcript. */
	sessionFile: string;
}

/**
 * Details on the rows a finished `/tan` leaves in its owner's session: a
 * breadcrumb the user sees (kept out of context) and a hidden record that
 * links the clone's output for the model. A tangent's reply to a message the
 * user sent it from Main leaves a breadcrumb alone.
 */
export interface TanResultDetails {
	/** The `/tan` job; absent on the card of a reply to a message the user sent the tangent. */
	jobId?: string;
	/** The clone's agent id; `agent://` and `history://` resolve its output and transcript. */
	agentId: string;
	/** What it was asked: the `/tan` request, or the message the user sent it. */
	work: string;
	failed: boolean;
	durationMs: number;
	/** On the user's breadcrumb: its report (or reply) in full, or why it failed; empty when it said nothing. */
	report?: string;
	/** On the user's breadcrumb: what its run cost and the tokens it used, when known. */
	cost?: number;
	tokens?: number;
}

export interface SkillPromptDetails {
	name: string;
	path: string;
	args?: string;
	/** The draft as submitted with its `/skill:<name>` token in place. A leading
	 *  token renders as a skill callout, a mid-prompt token as an inline chip in
	 *  a plain user bubble. Absent on sessions recorded before chips existed. */
	prompt?: string;
	/** Submitted draft with its skill token and any other inline atoms. */
	richText?: readonly RichTextPart[];
	/** User arguments appended to the stored skill prefix at projection time. */
	argsRichText?: readonly RichTextPart[];
	/** Replaces the text prefix in `content` when the skill itself contains masked text. */
	bodyRichText?: readonly RichTextPart[];
	/** The skill actually entered the steering queue; delivery mode alone does not set this. */
	steering?: true;
	lineCount: number;
	/** Internal: compact label shown for a queued custom message. Optional —
	 *  non-streaming skill prompts never set it. Stripped from persisted
	 *  `details` by `SessionManager.appendCustomMessageEntry` via the
	 *  `INTERNAL_DETAILS_FIELDS` allowlist below. */
	__queueChipText?: string;
}

/** Sentinel value for `AssistantMessage.errorMessage` indicating that the abort
 *  was an *expected internal transition* (plan-mode → execution compaction)
 *  and must NOT surface as a red "Operation aborted" line. Distinct from
 *  `undefined` (default) so user-cancel aborts with no errorMessage still
 *  render normally. Persists through SessionManager so history replay
 *  branches identically.
 *
 *  Consumers: `AgentSession.#handleAgentEvent` (stamper) writes this value;
 *  `EventController.#handleMessageEnd`, `AssistantMessageComponent`,
 *  `ui-helpers.addMessageToChat` (renderers), `AgentHubOverlayComponent
 *  #buildTranscriptLines`, `runPrintMode`, and `AcpAgent#replayAssistantMessage`
 *  (fallback error emission) read it via `isSilentAbort`. */
export const SILENT_ABORT_MARKER = "__omp.silent_abort__";

/** Type-guard for silent aborts. Renderers MUST call this helper so structured
 *  `errorId` and legacy persisted marker messages stay in lockstep. */
export function isSilentAbort(message: Pick<AssistantMessage, "errorId" | "errorMessage">): boolean {
	return AIError.is(message.errorId, AIError.Flag.SilentAbort) || message.errorMessage === SILENT_ABORT_MARKER;
}

/** Reason threaded through `AbortController.abort(reason)` when a person aborts
 *  the turn with Esc (see `AgentSession.abort`). The agent keeps it on the
 *  aborted assistant message's `errorMessage` so queued follow-ups and tool
 *  placeholders can distinguish a deliberate interrupt from a bare lifecycle
 *  abort, but interactive renderers suppress this redundant transcript line.
 *  Parent kills use {@link AGENT_KILL_LABEL}. */
export const USER_INTERRUPT_LABEL = "Interrupted by user";

/** Reason passed to `AgentSession.abort` when a parent kills a subagent through
 *  `proc://<id>/kill`. It interrupts the turn just like
 *  {@link USER_INTERRUPT_LABEL}, with distinct transcript text. */
export const AGENT_KILL_LABEL = "Stopped by parent agent";

/** An abort reason that marks a deliberate interrupt by a person or a parent agent. */
export type InterruptReason = typeof USER_INTERRUPT_LABEL | typeof AGENT_KILL_LABEL;

export function isInterruptReason(reason: unknown): reason is InterruptReason {
	return reason === USER_INTERRUPT_LABEL || reason === AGENT_KILL_LABEL;
}

export function isUserInterruptAbort(message: Pick<AssistantMessage, "errorId" | "errorMessage">): boolean {
	return AIError.is(message.errorId, AIError.Flag.UserInterrupt) || isInterruptReason(message.errorMessage);
}

export function shouldRenderAbortReason(message: Pick<AssistantMessage, "errorId" | "errorMessage">): boolean {
	return !isSilentAbort(message) && !isUserInterruptAbort(message);
}

/** Sentinel `errorMessage` the agent stamps on any abort that carried no custom
 *  reason (bare `abort()`). Renderers treat it as "no specific reason given". */
export const GENERIC_ABORT_SENTINEL = "Request was aborted";

/** Resolve the operator-facing label for an aborted assistant turn. A custom
 *  abort reason threaded onto `errorMessage` is returned verbatim; aborts with
 *  no threaded reason fall back to the retry-aware generic label. Call
 *  `shouldRenderAbortReason` before rendering when user interrupts should stay
 *  visually quiet. */
export function resolveAbortLabel(
	message: Pick<AssistantMessage, "errorId" | "errorMessage">,
	retryAttempt = 0,
): string {
	const genericAbort =
		AIError.is(message.errorId, AIError.Flag.Abort) ||
		!message.errorMessage ||
		message.errorMessage === GENERIC_ABORT_SENTINEL ||
		isSilentAbort(message);
	if (!genericAbort) {
		return message.errorMessage!;
	}
	if (retryAttempt > 0) {
		return `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`;
	}
	return "Operation aborted";
}

/** True when a persisted or extension-supplied value can be sent as custom-message content. */
export function isCustomMessageContent(content: unknown): content is CustomMessageContent {
	return typeof content === "string" || Array.isArray(content);
}

function normalizeCustomMessageContent(content: unknown): CustomMessageContent {
	return isCustomMessageContent(content) ? content : "";
}

function normalizeCustomMessageType(customType: unknown): string {
	return typeof customType === "string" && customType.length > 0 ? customType : DEFAULT_CUSTOM_MESSAGE_TYPE;
}

function normalizeCustomMessageAttribution(attribution: unknown): MessageAttribution {
	return attribution === "user" ? "user" : "agent";
}

function isCustomMessagePayloadObject<T>(
	payload: unknown,
): payload is Partial<Pick<CustomMessage<T>, CustomMessagePayloadField>> {
	return payload !== null && typeof payload === "object" && !Array.isArray(payload);
}

/** Normalizes extension-provided custom message input before it reaches session state or disk. */
export function normalizeCustomMessagePayload<T = unknown>(
	payload: CustomMessagePayload<T> | unknown,
): NormalizedCustomMessagePayload<T> {
	if (typeof payload === "string") {
		return {
			customType: DEFAULT_CUSTOM_MESSAGE_TYPE,
			content: payload,
			display: true,
			attribution: "agent",
		};
	}
	if (!isCustomMessagePayloadObject<T>(payload)) {
		const content = payload === undefined || payload === null ? "" : String(payload);
		return {
			customType: DEFAULT_CUSTOM_MESSAGE_TYPE,
			content,
			display: content.length > 0,
			attribution: "agent",
		};
	}
	return {
		customType: normalizeCustomMessageType(payload.customType),
		content: normalizeCustomMessageContent(payload.content),
		display: typeof payload.display === "boolean" ? payload.display : false,
		details: payload.details,
		attribution: normalizeCustomMessageAttribution(payload.attribution),
		...(payload.excludeFromContext === true ? { excludeFromContext: true } : {}),
	};
}

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	/** Images extracted from terminal graphics in the command's stdout. */
	images?: ImageContent[];
	meta?: OutputMeta;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for user-initiated Python executions via the $ command.
 * Shares the same kernel session as eval's Python backend.
 */
export interface PythonExecutionMessage {
	role: "pythonExecution";
	code: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	meta?: OutputMeta;
	timestamp: number;
	/** If true, this message is excluded from LLM context ($ prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: CustomMessageContent;
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Rendered and saved, never sent to the model (like `!!` bash rows). */
	excludeFromContext?: boolean;
	timestamp: number;
}

/**
 * Legacy hook message type (pre-extensions). Kept for session migration.
 */
export interface HookMessage<T = unknown> {
	role: "hookMessage";
	customType: string;
	content: CustomMessageContent;
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	timestamp: number;
}

/**
 * Message type for auto-read file mentions via @filepath syntax.
 */
export interface FileMentionMessage {
	role: "fileMention";
	files: Array<{
		path: string;
		content: string;
		lineCount?: number;
		/** File size in bytes, if known. */
		byteSize?: number;
		/** Why the file contents were omitted from auto-read. */
		skippedReason?: "tooLarge" | "binary";
		image?: ImageContent;
		audio?: AudioContent;
		video?: VideoReferenceContent;
	}>;
	timestamp: number;
}

/** True for a `/skill:<name>` prompt the user invoked directly (attribution `user`), as opposed to an agent/autoload injection. */
export function isUserInvokedSkillPrompt(message: CustomMessage): boolean {
	return message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user";
}

/**
 * True for a custom message that initiates a user-attributed turn: a directly
 * invoked `/skill:` prompt or a writable-collab peer's prompt. Agent redirects,
 * reminders, and auto-continues are not turn starts.
 */
export function isUserTurnInitiator(message: CustomMessage): boolean {
	return (
		isUserInvokedSkillPrompt(message) ||
		((message.customType === COLLAB_PROMPT_MESSAGE_TYPE || message.customType === BTW_INJECT_MESSAGE_TYPE) &&
			message.attribution === "user")
	);
}

/**
 * What `message`, saved after an aborted reply, says of whether a stream rule (TTSR) rewound that reply: true for
 * the rewind's own reminder, undefined for a record to look past, false for any other (the turn ended there).
 * Only the rewind's reminder carries `matched` without a `deliveryId`: a judged rule warning (`rules` only) or a
 * deferred notice (`deliveryId`) can follow a reply the user aborted. Looked past are the interrupted calls'
 * results, same-turn reminders, and rows outside the model's context or hidden records saved while the rerun
 * waits (a voice turn, a background dispatch breadcrumb, a background job's result), but not a saved cancellation.
 */
export function ttsrRewindEvidence(message: AgentMessage): boolean | undefined {
	if (message.role === "toolResult" || message.role === "developer") return undefined;
	if (message.role !== "custom") return false;
	if (message.customType === "ttsr-injection") {
		return isRecord(message.details) && "matched" in message.details && !("deliveryId" in message.details);
	}
	if (message.customType === TTSR_REWIND_CANCELLED_MESSAGE_TYPE || isUserTurnInitiator(message)) return false;
	return message.excludeFromContext === true || !message.display ? undefined : false;
}

/** Advisor note severities, weakest first; ranks severity thresholds such as `advisor.continueSeverity`. */
export const ADVISOR_SEVERITIES = ["nit", "concern", "blocker"] as const;

export type AdvisorSeverity = (typeof ADVISOR_SEVERITIES)[number];

/** One queued advice note. */
export interface AdvisorNote {
	note: string;
	severity?: AdvisorSeverity;
	/** Which configured advisor produced this note (omitted for the default advisor). */
	advisor?: string;
	/** Primary turns completed when note was emitted. */
	turn?: number;
	/** Primary turns elapsed before merged-batch delivery. */
	turnsAgo?: number;
}

/** Details payload on the batched `advisor` custom message rendered in the transcript. */
export interface AdvisorMessageDetails {
	notes: AdvisorNote[];
}

/** Custom message type for supervised process completions. */
export const LAUNCH_COMPLETION_MESSAGE_TYPE = "launch-completion";

/** Custom message type for output a running background job or service was asked to report (`notify` on `bash`). */
export const ASYNC_NOTIFY_MESSAGE_TYPE = "async-notify";

/** One background job's or service's share of an `async-notify` message. */
export interface AsyncNotifyReport {
	/** The job's id or the service's name, as `proc://` takes it. */
	id: string;
	type: "bash" | "service";
	/** Source of its `notify` regex. */
	pattern: string;
	/** Matching output lines, oldest first. */
	lines: string[];
	/** Matching lines left out of `lines`. */
	omitted: number;
	/** Whether it was still running when the notice was built. */
	running: boolean;
	/** It matched too often: this is its last notice. */
	stopped: boolean;
}

/** Details payload on the `async-notify` custom message drawn in the transcript. */
export interface AsyncNotifyDetails {
	reports: AsyncNotifyReport[];
}
