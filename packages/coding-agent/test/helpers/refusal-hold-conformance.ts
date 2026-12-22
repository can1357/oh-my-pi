/**
 * Conformance adapter between a real AgentSession and the refusal-hold model (copied byte-identical under
 * `../refusal-hold-model`). The session is driven only through its public API; each product
 * observation is mapped to one model event and checked as it happens. Provider payloads are read from what the scripted
 * provider received, after pi-ai's wire normalization, never from the session's assembly or from the model.
 */
import { vi } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	ASIDE_MESSAGE_DISCARD,
	Agent,
	type AgentContinueOptions,
	type AgentEvent,
	type AgentContext,
	type AgentLoopConfig,
	type AgentMessage,
	type AgentPromptOptions,
	type AgentTool,
	type AsideBoundary,
	type AsideMessage,
	type AsideThunk,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import * as agentLoop from "@oh-my-pi/pi-agent-core/agent-loop";
import { CompactionCancelledError, sessionEntryIdOf } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	Context,
	ImageContent,
	LiveSteerClaim,
	LiveSteering,
	Model,
	ToolCall,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { isSyntheticUser } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream, EventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { RetryErrorUpdate } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { MEMORY_RECALL_CHANGES_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type AgentSession,
	type NavigateTreeResult,
	PromptDroppedError,
	SESSION_DISPOSED_ERROR,
	SessionBusyError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import {
	SESSION_ACTIVATION_CUSTOM_TYPE,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	convertToLlm,
	demoteInterruptedThinking,
	isEmptyErrorTurn,
	isInterruptReason,
	isUserInterruptAbort,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	PROVIDER_REFUSAL_CUSTOM_TYPE,
	type ProviderRefusalData,
	refusalReportFileName,
} from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { isUserCompanionNotice } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { COMMITTED_HEAD_CUSTOM_TYPE, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgSessionMaxCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TodoTracker } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { isUserRequestEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import {
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { sameMessageContent, sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { ToolContextStore } from "@oh-my-pi/pi-coding-agent/tools/context";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { readerIncludesThinking } from "@oh-my-pi/snapcompact";
import type { DrivenCallKind } from "../refusal-hold-model/driven-calls";
import { checkProjection } from "../refusal-hold-model/entry-history";
import type { InputOutcome } from "../refusal-hold-model/input-settlement";
import { checkObservation } from "../refusal-hold-model/observation-checks";
import {
	type Event,
	initial,
	observe,
	type RefusalSource,
	type Result,
	type State,
	transition,
} from "../refusal-hold-model/refusal-hold-model";
import type { AppendedEntry, RewindRow } from "../refusal-hold-model/rewind-history";
import { createExtensionSession, disposeTestSessions, harnessDir } from "./t-agent-session-7";

/**
 * Public input routes the generator drives; `keyword` is a person prompt with the `ultrathink` magic keyword, `custom`
 * a person's custom-message prompt (`promptCustomMessage`), `long` a person prompt long enough that snapcompact's
 * image archive of it reduces the context (the seeded history, once per schedule), and `followUps` a person prompt
 * that carries one follow-up in `PromptOptions.followUps`, as the TUI submits several messages to an idle session
 * (input-controller.ts) and the CLI forwards them (main.ts): two items.
 */
export const entryRoutes = [
	"prompt",
	"keyword",
	"followUp",
	"ext",
	"own",
	"irc",
	"yield",
	"job",
	"custom",
	"long",
	"followUps",
] as const;
export type EntryRoute = (typeof entryRoutes)[number];
export const controlRoutes = ["retry", "resume"] as const;
export type ControlRoute = (typeof controlRoutes)[number];
/**
 * Refusal sources the test can fire through public fakes: the first model-call hook (live-run), the usage check and
 * the cost gate between two requests of one run, the transport's `onDispatchRefusal` before the payload goes out
 * (admission) or after (dispatch), the same callback fired after its run ended (late, expected not accepted), the
 * queued batch's preparation (`prepareQueuedMessages`' `onRefusal`), the Agent's dequeue hook, and the memory
 * publication check of the next caller that prepares a memory request (`SessionMemory.prepareMemoryRequest`). The
 * deferred arms bind to the main request that is written and not yet accepted, and fire at the end of a later move
 * while it still is: `deferred-terminal` calls that request's own `onDispatchRefusal`,
 * which the session marks `errorDispatchRefused`; `deferred-classifier` answers it with a provider refusal that never
 * streamed content (`stopReason: "error"`, `stopDetails.type: "refusal"`, turn-recovery.ts `isClassifierRefusal`),
 * and `deferred-classifier-tools` with one that first streams a completed tool call.
 */
export const armedSources = [
	"live-run",
	"usage-preflight",
	"cost-cap",
	"admission",
	"dispatch",
	"late",
	"queued-preparation",
	"dequeue",
	"memory",
	"deferred-terminal",
	"deferred-classifier",
	"deferred-classifier-tools",
] as const;
export type ArmedSource = (typeof armedSources)[number];
type DeferredSource = Extract<ArmedSource, `deferred-${string}`>;
function isDeferred(source: ArmedSource): source is DeferredSource {
	return source.startsWith("deferred-");
}
/** Public queue edits: session `clearQueue`, remove/take/pop/drop/withdraw/promote, and the Agent's lane clears. */
export const queueOps = [
	"clear",
	"remove",
	"take",
	"pop",
	"drop",
	"withdraw",
	"promote",
	"clear-steer",
	"clear-follow-up",
	"clear-all",
	"interrupt",
	"replace",
	"prioritize",
	"detach",
] as const;
export type QueueOp = (typeof queueOps)[number];
/**
 * Answers to the open provider call: a plain reply, a tool call, or a reply that first takes the queued steering live
 * into the response (`options.liveSteering`) and accepts or declines that frame; `fail`, an empty error turn with a
 * transient error ID, which the session retries on its own; `context`, one call to the context probe, whose execution
 * reports passive context, so the loop adds the tool batch's context message after its result; and `tool-open`, a reply
 * that streams one complete probe call and stays open, so a later abort ends it with that call unexecuted (any later
 * answer finishes it). With the producer tools ({@link ConformanceOptions.producerTools}) also `edits`, one reply with
 * enough `write` calls to make the mid-run todo nudge due, and `eval`, one call into the eval tool, whose prelude has a
 * first-call guide.
 */
export const answers = [
	"done",
	"tool",
	"live-accept",
	"live-decline",
	"fail",
	"context",
	"tool-open",
	"edits",
	"eval",
] as const;
export type Answer = (typeof answers)[number];
/**
 * Public session transitions: `resetSessionContext` (conversation), `abortForRewind` (rewind), `newSession`,
 * `switchSession` back to the session `newSession` left (switch) or onto a malformed file (switch-fail, rolled
 * back), `branch` and `navigateTree` at the last recorded user request, `navigateTree` at the reply before it
 * (navigate-reply, no hand-back), `navigateTree` back to the leaf the last navigation left (navigate-back), and the
 * interactive rewind (selector-controller.ts `#rewindTo`): `abortForRewind`, then `navigateTree` at the last recorded
 * user request (rewind-to) or at the reply before it (rewind-to-reply), in one call.
 */
export const resetMoves = [
	"conversation",
	"rewind",
	"new",
	"switch",
	"switch-fail",
	"branch",
	"navigate",
	"navigate-reply",
	"navigate-back",
	"rewind-to",
	"rewind-to-reply",
] as const;
export type ResetMove = (typeof resetMoves)[number];
/**
 * The driven call kinds: the model's, `rewind-abort` for `abortForRewind` called alone, outside
 * `withRewind` (selector-controller.ts 1687, the Esc restore of an unstarted turn with no user request), `dispose` for the
 * dispose move, and the kinds of the public calls refused after dispose's onset that no earlier kind names, each named
 * after its API.
 */
type CallKind = DrivenCallKind | "rewind-abort" | "dispose" | RefusedCallKind;
/** A settlement's outcome: the Agent's, or `direct` for input the loop emits without holding it. */
type SettleOutcome = InputOutcome | "direct";
/** The driven call each reset move makes. */
const RESET_CALL_KINDS: Record<ResetMove, CallKind> = {
	conversation: "reset-context",
	rewind: "rewind-abort",
	new: "new",
	switch: "switch",
	"switch-fail": "switch",
	branch: "branch",
	navigate: "navigate",
	"navigate-reply": "navigate",
	"navigate-back": "navigate",
	"rewind-to": "rewind-to",
	"rewind-to-reply": "rewind-to",
};
/**
 * Public side operations from outside: manual `session.compact` with the configured method order (compact), the
 * snapcompact mode (snapcompact) or the handoff mode (handoff), `session.runEphemeralTurn` (ephemeral), a summarizing
 * `session.navigateTree` (branch summary), and a `/btw` question (`runBtwTurn`) promoted by `session.branchFromBtw`
 * (btw). `ephemeral-hold` starts an ephemeral turn with a read tool in the background and parks its first request, so
 * other moves (a switch) can land before `release` answers it with a tool call; the turn then checks its session
 * before its next round.
 */
export const sideMoves = [
	"compact",
	"snapcompact",
	"handoff",
	"ephemeral",
	"branch-summary",
	"btw",
	"ephemeral-hold",
	"release",
] as const;
export type SideMove = (typeof sideMoves)[number];
/**
 * One public call after dispose's onset (the model's `entry-refused`): the session refuses it at its entry, before any
 * setup. The `enter` routes and side moves map onto these ({@link REFUSED_ROUTES}, {@link REFUSED_SIDES}); the named
 * rows make the others through
 * {@link Conformance.refuse}. `route` picks the person prompt's text, `outside` the person origin of a send or the
 * outside kind of a yield delivery, and `extension` sends through the test extension's `sendMessage`, whose runner
 * reports the send's failure.
 */
export type RefusedCall =
	| { api: "prompt"; route?: "keyword" | "long"; throwOnDrop?: boolean; followUps?: boolean }
	| { api: "promptCustomMessage"; throwOnDrop?: boolean }
	| { api: "sendUserMessage"; outside?: boolean; deliverAs?: "steer" | "followUp" | "aside" }
	| {
			api: "sendCustomMessage";
			deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
			triggerTurn: boolean;
			extension?: boolean;
	  }
	| { api: "yieldQueue.enqueueWithReceipt"; outside: boolean }
	| { api: "runEphemeralTurn"; readTools?: boolean; btw?: boolean }
	| { api: "navigateTree-summarize" }
	| { api: "compact"; mode?: "snapcompact" | "handoff" }
	| {
			api:
				| "resume"
				| "retry"
				| "steer"
				| "followUp"
				| "queueDeferredMessage"
				| "deliverIrcMessage"
				| "generateTitle"
				| "branchFromBtw"
				| "joinActiveTurn";
	  };
/** The driven call kinds of refused calls that no earlier kind names, after their APIs. */
type RefusedCallKind =
	| "promptCustomMessage"
	| "sendCustomMessage"
	| "queueDeferredMessage"
	| "deliverIrcMessage"
	| "runEphemeralTurn"
	| "branchFromBtw"
	| "compact"
	| "generateTitle"
	| "yieldQueue.enqueueWithReceipt"
	| "joinActiveTurn";
/**
 * A refused call's immutable `publicEntry` descriptor, carried only by driven calls opened after dispose's onset: what
 * the call was given, granting no authority.
 */
interface PublicEntry {
	api: string;
	throwOnDrop?: boolean;
	deliverAs?: string;
	triggerTurn?: boolean;
	text?: string;
	followUps?: string[];
	form?: "user" | "custom";
	mode?: string;
	/** A yield delivery's kind, the call's own argument: the stale reason names it. */
	yieldKind?: string;
}
/** How a refused call ended: its return value, a void return, or its rejection's class name and message. */
type Completion =
	| { kind: "return"; value: unknown }
	| { kind: "return-void" }
	| { kind: "reject"; name: string; message: string };
/** The refused call each `enter` route makes after dispose's onset. */
const REFUSED_ROUTES: Record<EntryRoute, RefusedCall> = {
	prompt: { api: "prompt" },
	keyword: { api: "prompt", route: "keyword" },
	long: { api: "prompt", route: "long" },
	followUps: { api: "prompt", followUps: true },
	custom: { api: "promptCustomMessage" },
	followUp: { api: "followUp" },
	ext: { api: "sendUserMessage" },
	own: { api: "sendUserMessage", outside: true },
	irc: { api: "deliverIrcMessage" },
	yield: { api: "yieldQueue.enqueueWithReceipt", outside: false },
	job: { api: "yieldQueue.enqueueWithReceipt", outside: true },
};
/** The refused call each side move makes after dispose's onset; `release` ends the parked operation instead. */
const REFUSED_SIDES: Record<Exclude<SideMove, "release">, RefusedCall> = {
	compact: { api: "compact" },
	snapcompact: { api: "compact", mode: "snapcompact" },
	handoff: { api: "compact", mode: "handoff" },
	ephemeral: { api: "runEphemeralTurn" },
	"ephemeral-hold": { api: "runEphemeralTurn", readTools: true },
	btw: { api: "runEphemeralTurn", btw: true },
	"branch-summary": { api: "navigateTree-summarize" },
};
type CompactionStrategy = NonNullable<Extract<Event, { type: "side-call" }>["compaction"]>["strategy"];
/** How a public entry reaches the session: a direct prompt, a queued message, or input held for an explicit request. */
type EntryPath = "direct" | "queued" | "kept";
/**
 * Derived prompt companions and boundary producers the adapter can make the session produce, for named replays and
 * random walks (not offered by the exhaustive generator): vibe or plan mode on (`setVibeModeState`, `setPlanModeState`
 * with a plan file that does not exist; the mode context every later prompt carries) and off (`vibe-exit`,
 * `plan-exit`, which drop every copy), one prompt's memory-recall notice (the system-prompt preparation's
 * `memoryNotice`, forced the way the product's own suite does, agent-session-refusal-hold.test.ts:1875-1883), and an
 * unfinished todo (`setTodoPhases`), which with enough edits in the run makes the mid-run todo nudge due (needs
 * {@link ConformanceOptions.producerTools}).
 */
export const producers = ["vibe", "vibe-exit", "plan", "plan-exit", "recall", "todo"] as const;
export type Producer = (typeof producers)[number];
/**
 * A model-call pass held open, for named replays (not offered by the generator): `park` makes the next pass wait in the
 * adapter's before-model-call hook, after its run dequeued the input and before the request is written, which is the
 * window where a withdrawal takes input back unwritten (the product suite parks the same hook,
 * queued-message-preparation.test.ts "makes no model call for a request whose only input a withdrawal took back");
 * `release` lets the pass go on to its handoff.
 */
export const passOps = ["park", "release"] as const;
export type PassOp = (typeof passOps)[number];
/** Derived kinds by the custom type of the companion the session prepends to a direct prompt. */
const derivedKinds = new Map<string, "keyword" | "mode" | "memory-recall">([
	[VIBE_MODE_CONTEXT_MESSAGE_TYPE, "mode"],
	[PLAN_MODE_CONTEXT_MESSAGE_TYPE, "mode"],
	["goal-mode-context", "mode"],
	[MEMORY_RECALL_CHANGES_MESSAGE_TYPE, "memory-recall"],
]);
/** Bookkeeping entry types: their journal rows carry only their type. */
const BOOKKEEPING_ENTRY_TYPES: Record<string, true> = {
	label: true,
	mode_change: true,
	model_change: true,
	model_preset: true,
	model_usage: true,
	thinking_level_change: true,
	sampling_change: true,
	service_tier_change: true,
	ttsr_injection: true,
	credential_pin: true,
	session_init: true,
};
/** The custom type of the entry the test extension appends through `appendEntry` (move `append entry`). */
export const EXTENSION_ENTRY_TYPE = "conformance-extension-entry";
/**
 * Custom types of journal rows that name no item, output or marker and are no input the session tags: the classifier
 * refusal's report entry (provider-refusal.ts), the committed system-prompt head
 * (agent-session.ts 9373), the exit diagnostics' tool start, session activation and the session exit dispose writes at
 * its onset (exit-diagnostics.ts; agent-session.ts 5972-6003), and the test extension's own state entry. Any other such
 * row fails the run as HARNESS.
 */
const BACKGROUND_CUSTOM_TYPES = new Set<string>([
	PROVIDER_REFUSAL_CUSTOM_TYPE,
	COMMITTED_HEAD_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	SESSION_ACTIVATION_CUSTOM_TYPE,
	SESSION_EXIT_CUSTOM_TYPE,
	EXTENSION_ENTRY_TYPE,
]);
/**
 * The Agent's hold marks on an input message, registered symbols it does not export (agent.ts 114, 121; the session's
 * own copies, agent-session.ts 1177, 1193): derived input of its request, and input whose refusal or abort gives it
 * back to its owner.
 */
const DERIVED_INPUT = Symbol.for("@oh-my-pi/pi-agent-core/derived-input");
const UNACCEPTED_RETURN = Symbol.for("@oh-my-pi/pi-agent-core/unaccepted-return");
const RECALL_NOTICE = "Memory recall changes prepared for the person's prompt";
/** The drain unit and the derived kind of one run-owned boundary notice. */
interface BoundaryProducer {
	source: Extract<Event, { type: "boundary-offer" }>["source"];
	kind: "step-notice" | "delivery-guide";
}
/**
 * Run-owned boundary notices by the custom type their aside thunk builds: the mid-run todo nudge (todo-tracker.ts
 * `MID_RUN_NUDGE_MESSAGE_TYPE`), the eval prelude first-call guide (session-tools.ts `EVAL_PRELUDE_GUIDE_MESSAGE_TYPE`)
 * and the Python memory notice (eval/py/memory-guard.ts `PYTHON_MEMORY_NOTICE_TYPE`); the first two constants are not
 * exported.
 */
const boundaryProducers: Record<string, BoundaryProducer | undefined> = {
	"mid-run-todo-nudge": { source: "todo", kind: "step-notice" },
	"eval-prelude-guide": { source: "guide", kind: "delivery-guide" },
	"python-memory-notice": { source: "memory", kind: "step-notice" },
};
/**
 * Mutating tool results since the last todo touch that make the nudge due (todo-tracker.ts
 * `MID_RUN_NUDGE_MUTATION_THRESHOLD`).
 */
const NUDGE_EDITS = 12;
/** The producer session's eval prelude: a first-call guide makes its first call send the guide after the tool batch. */
const ORACLE_PRELUDE: EvalPreludeDefinition = {
	name: "oracle",
	documentation: "Oracle prelude for the conformance session.",
	firstCallDocumentation: "Call oracle.ping() before anything else.",
	javascript: "",
	python: "",
	exports: [],
};

export type Move =
	| { type: "enter"; route: EntryRoute }
	| { type: "control"; route: ControlRoute }
	| { type: "arm"; source: ArmedSource }
	| { type: "answer"; outcome: Answer }
	| { type: "abort" }
	| { type: "queue"; op: QueueOp }
	| { type: "stop-hook" }
	| { type: "reset"; kind: ResetMove }
	| { type: "side"; kind: SideMove }
	| { type: "produce"; producer: Producer }
	| { type: "pass"; op: PassOp }
	/** The test extension's `appendEntry` at the leaf. */
	| { type: "append" }
	/** `session.dispose()` as a background driven call. */
	| { type: "dispose" };

export function moveLabel(move: Move): string {
	switch (move.type) {
		case "enter":
			return `enter ${move.route}`;
		case "control":
			return `control ${move.route}`;
		case "arm":
			return `arm ${move.source}`;
		case "answer":
			return `answer ${move.outcome}`;
		case "abort":
			return "abort";
		case "queue":
			return `queue ${move.op}`;
		case "stop-hook":
			return "stop-hook";
		case "reset":
			return `reset ${move.kind}`;
		case "side":
			return `side ${move.kind}`;
		case "produce":
			return `produce ${move.producer}`;
		case "pass":
			return `pass ${move.op}`;
		case "append":
			return "append entry";
		case "dispose":
			return "dispose";
	}
}

/**
 * SAFETY: the product did what a hold invariant or the received-payload check forbids. MODEL: the model's own
 * representation checks (W, Z, S1, D1, C2, ...) reject the model's own transition, whatever the product did.
 * DRAIN-DEADLINE: a dispose took the product's whole 5000 ms drain bound from its onset to its seal.
 * DRIVEN-REJECTION: `dispose()` itself rejected.
 */
export type FailureClass =
	| "SAFETY"
	| "MODEL"
	| "STRUCTURAL"
	| "OBSERVATION"
	| "PROJECTION"
	| "SEAM"
	| "HARNESS"
	| "LOST"
	| "STALL"
	| "DRAIN-DEADLINE"
	| "DRIVEN-REJECTION";

/** Checks that compare the product's observations with the hold rule; the others check the model's own state. */
const productChecks: Record<string, true> = {
	I1: true,
	I2: true,
	I3: true,
	I4: true,
	I5: true,
	H1: true,
	T1: true,
	V1: true,
	C1: true,
	W1: true,
	P1: true,
	A1: true,
	O1: true,
};

export interface Failure {
	class: FailureClass;
	detail: string;
	/** Index into the event trace of the failing event, when one failed. */
	event?: number;
}

const MARKER = /oracle-([a-z]\d\d)-end/g;
/**
 * A main run's reply names the request it answers in its text (`Reply to rN`) or in its tool call IDs
 * (`<tool>-rN[-n]`). The transcript, the persisted entry, a reload and a wire payload all keep both, so a reply or a tool
 * result maps to the output record the adapter reported for it wherever it appears.
 */
const REPLY_TEXT = /^Reply to (r\d+)$/;
const TOOL_CALL_ID = /^[a-z]+-(r\d+)(?:-\d+)?$/;
type TerminalRecord = Extract<Event, { type: "terminal-record" }>["record"];
/** The stop reasons that end a turn without a reply: such a turn is a terminal record at its `message_end`. */
type TerminalOutcome = Extract<TerminalRecord, { role: "assistant" }>["outcome"];
/** A dropped input's phase: one, or the candidates when its sink cannot tell the drop sites apart. */
type DropPhases = NonNullable<Extract<Event, { type: "input-result" }>["dropPhase"]>;
/**
 * The tool call ID a stale-result note names (transform-messages.ts 1817): pi-ai rewrites a tool result whose call a
 * rebuild dropped as this synthetic user note.
 */
const STALE_NOTE_ID = /^<stale-tool-result [^>]*\bid="([^"]*)"/;
/** First lines of core compaction's turn-prefix and short-summary prompts (agent/src/compaction/prompts). */
const TURN_PREFIX_PROMPT = "Turn prefix too large; recent-work suffix retained.";
const SHORT_SUMMARY_PROMPT = "Summarize conversation changes as a pull request description.";
const REFUSAL = new RangeError("refusal-hold conformance: refused before the request");
const DENIAL = new Error("refusal-hold conformance: usage limit reached for every candidate model");
const DISPATCH_REFUSAL = new RangeError("refusal-hold conformance: the transport refused the request");
const PREPARATION_REFUSAL = new RangeError("refusal-hold conformance: the queued batch's preparation refused it");
const DEQUEUE_REFUSAL = new RangeError("refusal-hold conformance: the dequeue hook refused the batch");
const MEMORY_REFUSAL = new RangeError("refusal-hold conformance: memory publication refused the request");
const CLASSIFIER_REFUSAL = "refusal-hold conformance: the provider's classifier refused the request";
/** The gate-stop reply the loop ends a run with when a withdrawal left its request nothing to send (agent-loop.ts). */
const WITHDRAWN_STOP = "Stopped before model call: its input was withdrawn";
/**
 * Prompt text long enough that snapcompact images part of it: the archive keeps one frame's worth of text verbatim at
 * each edge (snapcompact.ts `TEXT_EDGE_PAGES`) and images the middle, which must cost fewer tokens than its text.
 */
const LONG_TEXT = Array.from(
	{ length: 2000 },
	(_, line) => `Seeded prompt line ${line}: kept as text until an archive images it.`,
).join("\n");
const CUSTOM_PROMPT = "oracle-custom";
const PERSON = { origin: "outside" } as const;
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const marker = (id: string): string => `oracle-${id}-end`;

/** Item IDs in `value`'s serialized text, in order, one per occurrence. */
function markersIn(value: unknown): string[] {
	return [...JSON.stringify(value ?? null).matchAll(MARKER)].map(match => match[1]!);
}

/**
 * What a message says, without the details a session keeps beside it (an IRC record repeats its body there): its
 * content, or a compaction or branch summary's `summary` text.
 */
function contentOf(message: { role: string }): unknown {
	if ("content" in message) return message.content;
	return "summary" in message ? message.summary : undefined;
}

/** The text of a message's content: a string, or its text parts joined. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

/**
 * Session-written messages that stand for one item each and carry no marker, by their text: the manual-continue
 * directive a resume sends. Every directive has the same text, so a message holding it maps to the resume entries in
 * occurrence order. (Keyword notices are named by their owner group, `#nameNotices`.)
 */
type Directives = ReadonlyMap<string, readonly string[]>;

/** One item a message names: a marker, or a keyword notice's text, named once its owner group is known. */
interface Token {
	id: string | undefined;
	notice?: string;
}

/** Hold-relevant item IDs of a message list, in order; assistant turns carry none. */
function messageMarkers(messages: readonly { role: string }[], directives?: Directives): string[] {
	const next = new Map<string, number>();
	return messages.flatMap(message => {
		if (message.role === "assistant") return [];
		const found = markersIn(contentOf(message));
		if (found.length > 0 || !directives?.size) return found;
		const text = textOf(contentOf(message));
		for (const [directive, ids] of directives) {
			if (!text.includes(directive)) continue;
			const index = next.get(directive) ?? 0;
			next.set(directive, index + 1);
			const id = ids[index];
			return id ? [id] : [];
		}
		return [];
	});
}

/** The request an assistant message answers, read from its own text or tool call IDs ({@link REPLY_TEXT}). */
function replyRequest(message: { role: string }): string | undefined {
	if (message.role !== "assistant" || !("content" in message) || !Array.isArray(message.content)) return undefined;
	for (const part of message.content as unknown[]) {
		if (typeof part !== "object" || part === null) continue;
		const match =
			"text" in part && typeof part.text === "string"
				? REPLY_TEXT.exec(part.text)
				: "id" in part && typeof part.id === "string"
					? TOOL_CALL_ID.exec(part.id)
					: null;
		if (match) return match[1];
	}
	return undefined;
}

/**
 * An assistant record's content flags, read from the saved message (`nonToolContent`: a block the rebuild's tool-call
 * strip keeps whatever the pairing, session-context.ts 1034-1055).
 */
function contentFlags(message: AssistantMessage): { text: boolean; meaningful: boolean; nonToolContent: boolean } {
	return {
		text: message.content.some(part => part.type === "text"),
		meaningful: !isEmptyErrorTurn(message),
		nonToolContent: message.content.some(part => part.type !== "toolCall" && part.type !== "redactedThinking"),
	};
}

/**
 * The fake provider's reply timestamps: strictly increasing, so no two replies share a persistence key
 * (turn-persistence.ts 41-50), unstamped (even) requests included, where only the timestamp, model and stop reason tell
 * two replies apart.
 */
const replyClock = { last: 0 };

function replyTimestamp(): number {
	replyClock.last = Math.max(Date.now(), replyClock.last + 1);
	return replyClock.last;
}

/** A message the fake provider streams; a main call's messages carry its {@link ProviderCall.responseId}. */
function reply(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	responseId?: string,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		timestamp: replyTimestamp(),
		...(responseId === undefined ? {} : { responseId }),
	};
}

/** The session's own bound on a refusal report's write; past it, the journal tail goes on without the file. */
const REFUSAL_REPORT_TIMEOUT_MS = 3_000;
/** The product's dispose drain bound (`POST_PROMPT_DRAIN_TIMEOUT_MS`, agent-session.ts 828). */
const DRAIN_BOUND_MS = 5_000;
/** The custom type of the custom messages the refused sends and deferred messages carry. */
const REFUSED_CUSTOM = "oracle-refused";
/** The public entries rows Q, S, M and A prepare across dispose's onset ({@link Conformance.enterPrepared}). */
export type PreparedRoute = "steer" | "synthetic-followUp" | "custom" | "user-wake";
/** Each prepared entry's text before its marker, and the custom type of the two custom routes. */
const PREPARED_TEXT: Record<PreparedRoute, string> = {
	steer: "Person steer",
	"synthetic-followUp": "Synthetic directive",
	custom: "Custom message",
	"user-wake": "User-authored wake",
};
const PREPARED_CUSTOM = "oracle-prepared";
/** A 1x1 PNG, the product suite's own (agent-session-refusal-hold.test.ts 104-108). */
const PREPARED_IMAGE: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJTcAAAAASUVORK5CYII=",
};

const probeTool: AgentTool = {
	name: "probe",
	label: "probe",
	description: "probe",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "probed" }] }),
};

/** The tool batch context the context probe reports while it runs. */
const TOOL_CONTEXT = "Tool context from the context probe";
/**
 * A tool whose execution reports passive context through its tool context (`addAdditionalContext`, agent-loop.ts
 * 4356-4358), which the loop sends after the batch's results as a developer message (`createAdditionalContextMessage`).
 */
const contextProbeTool: AgentTool = {
	name: "context",
	label: "context",
	description: "context",
	parameters: type({}),
	execute: async (_toolCallId, _params, _signal, _onUpdate, context) => {
		context?.addAdditionalContext?.(TOOL_CONTEXT);
		return { content: [{ type: "text", text: "context noted" }] };
	},
};

/** A tool with no effect but its result text: the session reads only the tool names these stand for. */
function namedTool(name: string, execute: () => void = () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}),
		execute: async () => {
			execute();
			return { content: [{ type: "text", text: `${name} done` }] };
		},
	};
}

/** One primary provider invocation, parked until the schedule answers it. */
interface ProviderCall {
	request: string;
	stream: AssistantMessageEventStream;
	/** Item IDs of the payload as the provider received it, after wire normalization. */
	payload: string[];
	/** The same payload as records: its items with the reported output records in between ({@link #recordPath}). */
	records: string[];
	/** Records of the tool results the payload carries as stale-result notes, in payload order ({@link #staleNotes}). */
	staleToolResults: string[];
	/** `readerIncludesThinking` of the call's own model, as the session computes it for that call's conversion. */
	includeInterruptedThinking: boolean;
	/** The provider pushed `start`. */
	started: boolean;
	/** The schedule answered it, or its abort ended it. */
	ended: boolean;
	taken: boolean;
	/** The transport refused it (armed `admission` or `dispatch`): its abort ends it refused, not stopped. */
	refused: boolean;
	/** The schedule's `fail` answer ended it with an error turn, which answers this request. */
	failed: boolean;
	/** The reply `tool-open` streams and leaves open, which a later answer finishes. */
	open: AssistantMessage | undefined;
	/**
	 * The provider response ID every message of an odd-numbered request carries, so both forms of the session's
	 * persistence key stay covered (turn-persistence.ts 29-50). The loop's aborted reply copies the
	 * streamed partial by value (agent-loop.ts 3518, 3389, 631), so a disconnected save names a stamped call by it.
	 */
	responseId: string | undefined;
	/** The disconnect ({@link Conformance.#disconnects}) during which an abort ended this call, if any. */
	disconnectAbort: number | undefined;
	/** The provider's live steering source for this call (`options.liveSteering`), when the loop offered one. */
	liveSteering: LiveSteering | undefined;
	/** The transport's `onDispatchRefusal` for this request, which a deferred terminal arm calls later. */
	dispatchRefusal: ((error: unknown) => void) | undefined;
}

/** The run the Agent is in, as the adapter observed it. */
interface RunView {
	/** An `Agent.continue` run claims at its first committed batch, or at its first model call with none. */
	claimed: boolean;
	/** The idle controller that owns a continue run's first preparation, before the run claims. */
	continuation: string;
	/** The retry or resume control whose call started this run. */
	control: string | undefined;
	/** Items the claim named, plus committed batches, in order. */
	scope: string[];
	/** The next load number when the run started: reloads from it on do not rename its own input ({@link #aliasOf}). */
	loads: number;
	preparations: string[];
	/** Originals of batches the Agent queued for delivery in this run. */
	committed: string[];
	/** A batch committed inside the run since its last pass: the next pass's new input includes its carry. */
	batchInPass: boolean;
	/** A `session.abort` call came while this run was open. */
	aborted: boolean;
	/**
	 * The run was claimed when that abort came, so the model holds its abort barrier on this run until the loop's
	 * `agent_end` settles it.
	 */
	abortBarrier: boolean;
	/** The provider call open when that abort came: the aborted turn answers it. */
	abortedCall: string | undefined;
	requests: string[];
	/** First request of the run whose model call named each input id (the first wins). */
	origins: Map<string, string>;
	/** Each input id the loop emitted, with the number of the run's requests written by then. */
	emitted: Map<string, number>;
	/** The Agent's refusal generation at the run's start: a settlement past it is refused (agent.ts `#requestOutcome`). */
	refusalGeneration: number;
	/** The continuation signal of an `Agent.continue` run: its abort aborts the loop alone. */
	signal: AbortSignal | undefined;
	/** The run's accepted terminal refusal, with its identity, which its saved refusal row names. */
	refusal: { source: RefusalSource; request: number; id: string } | undefined;
	/**
	 * Input the refused request's own held settlement named after its terminal refusal: that settlement records it held
	 * in place, so no `refused-batch-withhold` names it again.
	 */
	heldBySettlement: Set<string>;
	/**
	 * Input the loop recorded `direct` after the run's terminal refusal: no settlement held it and
	 * the refusal came before it, so the run's end withholds it (agent-session.ts 7077, `#withholdRefusedPromptInput`).
	 */
	directAfterRefusal: Set<string>;
	/** Product transcript length when the run started. */
	transcriptAtClaim: number;
	/** Product transcript length when the refusal was accepted. */
	transcriptAtRefusal: number | undefined;
	/**
	 * Product transcript length at the run's last acceptance or boundary drain: the session's cost-cap hook refuses
	 * at the next model call without a callback the adapter could see, and nothing records between.
	 */
	transcriptSeen: number;
	/**
	 * Dequeued input a queue edit took back before the run's request was written, since the run's last request: what a
	 * request the loop stops for its withdrawn input was prepared with.
	 */
	withdrawn: string[];
	/**
	 * The run's ended or failed turns, reported as terminal records at their `message_end`, with their saved key
	 * ({@link #outputOf}) and the request each answers (none for a turn the loop ended before its next request).
	 */
	terminal: { message: AssistantMessage; key: string; outcome: TerminalOutcome; request: string | undefined }[];
	/** Items a live branch or tree navigation took off the selected history while this run went on. */
	movedOff: Set<string>;
	/** A live branch or tree navigation happened while this run went on. */
	moved: boolean;
	ended: boolean;
}

/**
 * A driven session call in flight: its identity and operation kind (none for the IRC delivery
 * and compaction, which write no latch), whether it is still open, the input it delivers, its call-tagged saves no fold
 * or emission named yet, and the first input or control entry reported inside it, which its prompt or retry clear
 * names.
 */
interface DrivenCall {
	id: string;
	kind: CallKind | undefined;
	open: boolean;
	ids: string[];
	pending: Set<string>;
	entry?: string;
}

/**
 * The dispose move: its driven call and promise, the onset and seal times
 * (`performance.now()`), the event count at the onset, and, read at its start, the leaf, the last recorded user request
 * and the session ID, which the named rows' calls after the seal target.
 */
interface DisposeState {
	call: DrivenCall;
	work: Promise<void>;
	settled: boolean;
	begun?: number;
	sealed?: number;
	firstEvent?: number;
	leaf: string | null;
	lastRequest: string | undefined;
	sessionId: string;
}

/** A named row's dispose pause ({@link Conformance.armDisposePause}): whether its handler holds dispose, and its release. */
interface DisposePause {
	gate: PromiseWithResolvers<void>;
	reached: boolean;
	released: boolean;
}

/** A refused call in flight: the prompt it handed back, and whether that came after the call returned. */
interface RefusedCapture {
	text: string | undefined;
	returned: boolean;
	dropped?: DroppedPrompt;
	late?: boolean;
}

/** Where a save landed in the journal: its entry, and its logical leaf with the entry that leaf was read from. */
interface Journal {
	entry: string;
	leaf: string | null;
	leafEntry: string | null;
}

/** A journal row's logical binding: an item or output record, null for a background row, or pending its entry tag. */
type Binding = Exclude<AppendedEntry["binding"], undefined>;

/** `entry`'s journal row, or undefined for an entry type the row table does not name. */
function branchRow(entry: SessionEntry): RewindRow | undefined {
	switch (entry.type) {
		case "custom_message":
			return {
				type: "custom_message",
				customType: entry.customType,
				...(entry.promptPrelude !== undefined ? { promptPrelude: entry.promptPrelude } : {}),
				companionNotice: isUserCompanionNotice(entry),
				display: entry.display,
				attribution: entry.attribution ?? null,
				excludeFromContext: entry.excludeFromContext === true,
				userRequest: isUserRequestEntry(entry),
			};
		case "message":
			return { type: "message", role: entry.message.role };
		case "reset_boundary":
		case "compaction":
		case "branch_summary":
			return { type: entry.type };
		case "custom":
			return { type: "custom", customType: entry.customType };
		default:
			return Object.hasOwn(BOOKKEEPING_ENTRY_TYPES, entry.type)
				? { type: "other", entryType: entry.type }
				: undefined;
	}
}

/** A product frame: its function name as Bun names it, and its file's base name. */
interface Frame {
	name: string;
	file: string;
}

/**
 * The product's frames on the current stack, innermost first. Bun names private methods and the async functions that
 * await; a public method that returns a private promise without awaiting it is not in the chain.
 */
function productFrames(depth = 200): Frame[] {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = depth;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	return stack.split("\n").flatMap(line => {
		const match =
			/^\s*at (?:async )?(.+?) \(.*\/packages\/(?:agent|coding-agent)\/src\/(?:.*\/)?([^/:]+):\d+:\d+\)$/.exec(line);
		return match ? [{ name: match[1]!, file: match[2]! }] : [];
	});
}

function chainOf(frames: readonly Frame[]): string {
	return frames.map(frame => `${frame.name}(${frame.file})`).join(" < ");
}

/**
 * A latch write's source: the model's, and `navigate-keep`: navigateTree setting back a
 * latch that was set before its reset's clear (agent-session.ts about 21668), on every host.
 */
type LatchSource = NonNullable<Extract<Event, { type: "wake-gate" }>["source"]> | "navigate-keep";
type AutoTrigger = "compaction" | "interrupted-resume";

/**
 * The automatic maintenance passes that schedule a compaction continuation (session-maintenance.ts): out of the domain
 * (`compaction.enabled` is off), so one seen fails the run as HARNESS.
 */
const COMPACTION_SCHEDULERS = new Set([
	"#commitAutoCompactionResult",
	"runAutoCompaction",
	"#runExperimentalContextRollover",
	"#runAutoShake",
]);

const named = (frames: readonly Frame[], ...names: string[]) => frames.some(frame => names.includes(frame.name));

/**
 * The latch's reset rows: the transition whose
 * `resetSessionState` call this is, named by the calling frame, with its reset kind. `#branchIntoNewSession` is the
 * branch row only under `branch`: fork reaches it too and must match no row.
 */
const RESET_SITES: readonly { caller: string; resetKind: string; matches?: (frames: readonly Frame[]) => boolean }[] = [
	{ caller: "navigateTree", resetKind: "navigate-tree" },
	{
		caller: "#branchIntoNewSession",
		resetKind: "branch",
		matches: frames => named(frames, "branch") && !named(frames, "fork"),
	},
	{ caller: "branchFromBtw", resetKind: "btw-branch" },
	{ caller: "switchSession", resetKind: "switch" },
	{ caller: "newSession", resetKind: "new" },
	{ caller: "resetSessionContext", resetKind: "reset-context" },
];

/** The reset rows a chain matches: its calling frame, and the row's own chain condition. */
function resetSites(frames: readonly Frame[]): (typeof RESET_SITES)[number][] {
	return RESET_SITES.filter(site => frames[0]?.name === site.caller && (site.matches?.(frames) ?? true));
}

/**
 * The restoration of a run's chain at a full acceptance after a live move (agent-session.ts): queued by
 * `#queueRunChainRecord` from the input-sent handler, it saves what the selected branch lacks of the chain, splices the
 * chain back with one `agent.replaceMessages` and schedules the deferred redraw.
 */
const RESTORATION = "#restoreRunChainAtAcceptance";
/**
 * A run's reply or tool result put back in its chain (agent-session.ts): its transcript repair is one
 * `agent.replaceMessages`, after which it schedules the same deferred redraw. Its `#dropFromTranscript` path is no
 * repair: that call emits its own rewrite at once.
 */
const CHAIN_REPAIR = "#recordInRunChain";

/**
 * The session's `transcript_rewritten` sources, by the function that calls `#emitSessionEvent`: the deferred redraw
 * (`#sendTranscriptRedraw`, `transcript-redrawn`), a reply's save that records moved input (`#persistMessageEnd`) and a
 * record taken out of the transcript (`#dropFromTranscript`). Any other source
 * fails the run as HARNESS.
 */
const REDRAW = "#sendTranscriptRedraw";
const REWRITE_SOURCES = new Set([REDRAW, "#persistMessageEnd", "#dropFromTranscript"]);

/**
 * The records a restoration's splice inserted or moved: `after`'s records
 * outside one longest common subsequence of the two record orders, in `after`'s order; equal orders give none. One
 * fixed rule picks the subsequence, so the same orders always give the same ids: the standard O(n*m) table of
 * common-subsequence lengths over (before, after) prefixes, backtracked from the end, taking a match when the records
 * are equal and, on a tie between dropping from `before` and dropping from `after`, dropping `before`'s later record,
 * which keeps the earliest old record ([X, P] -> [P, X] keeps X, so the ids are [P]).
 */
export function restoredIds(before: readonly string[], after: readonly string[]): string[] {
	const lengths = Array.from({ length: before.length + 1 }, () => Array.from({ length: after.length + 1 }, () => 0));
	for (let i = 1; i <= before.length; i++)
		for (let j = 1; j <= after.length; j++)
			lengths[i]![j] =
				before[i - 1] === after[j - 1]
					? lengths[i - 1]![j - 1]! + 1
					: Math.max(lengths[i - 1]![j]!, lengths[i]![j - 1]!);
	const kept = new Set<number>();
	for (let i = before.length, j = after.length; i > 0 && j > 0;) {
		if (before[i - 1] === after[j - 1]) {
			kept.add(j - 1);
			i--;
			j--;
		} else if (lengths[i - 1]![j]! >= lengths[i]![j - 1]!) i--;
		else j--;
	}
	return after.filter((_, at) => !kept.has(at));
}

/**
 * What readiness reads at a quiet point. An open run is ready only at its own boundary: an
 * open provider call or a parked pass (a run that terminated is no longer open). A driven call in its setup and a
 * background side operation that has not parked are pending, and at a boundary when one stands. A deferred redraw a
 * scheduler logged and the session has not sent is pending whatever stands: its save tail awaits nothing the harness
 * holds (agent-session.ts 6250-6260, 6532, 6955-6967). So is a dispose that has not settled, unless a named row holds it
 * paused: nothing in it waits on the harness, so the quiet point after it is its settlement.
 */
export interface ReadinessState {
	runClaimed: boolean;
	openCall: boolean;
	parkedPass: boolean;
	parkedSide: boolean;
	/** The loop callbacks and tool executions still settling. */
	runPending: readonly string[];
	/** Driven calls in their setup, and a background side operation that has not parked. */
	setupPending: readonly string[];
	redrawPending: readonly string[];
	/** `session.waitForIdle()` resolved since the last change of progress. */
	idleSettled: boolean;
	/** The dispose move's call has not settled and no row's pause holds it. */
	disposing?: boolean;
}

/** `idle`: no open run, nothing pending and no boundary, so readiness waits for one `session.waitForIdle()`. */
export type Readiness = "ready" | "pending" | "idle" | "lost";

export function readiness(s: ReadinessState): Readiness {
	if (s.redrawPending.length > 0 || s.disposing) return "pending";
	if (s.runClaimed) {
		if (s.openCall || s.parkedPass) return "ready";
		return s.runPending.length > 0 || s.setupPending.length > 0 ? "pending" : "lost";
	}
	if (s.openCall || s.parkedPass || s.parkedSide) return "ready";
	if (s.runPending.length > 0 || s.setupPending.length > 0) return "pending";
	return s.idleSettled ? "ready" : "idle";
}

/**
 * The bound of one readiness wait: the test's own `ORACLE_WALK_TIMEOUT_MS` (default 60 s). Readiness never goes ahead on
 * time; past the bound the run fails as STALL with what was pending.
 */
const STALL_MS = Number(Bun.env.ORACLE_WALK_TIMEOUT_MS ?? 60_000);

/** Whether `work` settled within {@link STALL_MS}; the work goes on either way. */
async function withinStallBound(work: Promise<unknown>): Promise<boolean> {
	const stalled = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => stalled.resolve(false), STALL_MS);
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			stalled.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The latch setter's site table: each row names the frames of the whole chain, private and public
 * alike, that identify its source. A chain matching no row or more than one fails the run as HARNESS.
 */
const SETTER_SITES: readonly { source: LatchSource; matches: (frames: readonly Frame[]) => boolean }[] = [
	{ source: "abort", matches: ([caller]) => caller?.name === "abort" && caller.file === "agent-session.ts" },
	{ source: "navigate-keep", matches: ([caller]) => caller?.name === "navigateTree" },
	{
		source: "prompt",
		matches: frames =>
			frames[0]?.name === "#noteUserTurn" &&
			named(frames, "#prompt", "#admitSubmission") &&
			!named(frames, "resume", "#resumeIdle"),
	},
	{
		source: "resume",
		matches: frames => frames[0]?.name === "#noteUserTurn" && named(frames, "resume", "#resumeIdle"),
	},
	{ source: "queue-user", matches: ([caller]) => caller?.name === "#queueUserMessage" },
	{
		source: "followUps",
		matches: ([caller, release]) =>
			caller?.file === "agent-session.ts" && release?.name === "release" && release.file === "prompt-follow-ups.ts",
	},
	{ source: "retry", matches: ([caller]) => caller?.name === "#retry" },
];

/** The self-test's retry row: a manual retry of the refused turn the live-run arm left (`#retry` clears the latch). */
const RETRY_SELF_TEST: Move[] = [
	{ type: "arm", source: "live-run" },
	{ type: "enter", route: "prompt" },
	{ type: "control", route: "retry" },
];

/** The driven call the current async context runs in; Bun carries the store through awaits. */
const callScope = new AsyncLocalStorage<DrivenCall>();
/** The request whose acceptance the session's input-sent handler runs for. */
const acceptScope = new AsyncLocalStorage<string>();

/**
 * Each session's own SessionAdvisors (agent-session.ts 4278) with the conformance hook that reports its latch writes:
 * the prototype wraps act only for a registered instance.
 */
const latchOwners = new WeakMap<object, (kind: "set" | "reset", value: boolean) => void>();
let latchRestore: (() => void) | undefined;

function installLatchSeams(): void {
	if (latchRestore) return;
	const proto = SessionAdvisors.prototype;
	const descriptor = Object.getOwnPropertyDescriptor(proto, "autoResumeSuppressed");
	if (!descriptor?.get || !descriptor.set) throw new Error("SessionAdvisors.autoResumeSuppressed is no accessor");
	const { get, set } = descriptor;
	const reset = proto.resetSessionState;
	Object.defineProperty(proto, "autoResumeSuppressed", {
		...descriptor,
		set(this: SessionAdvisors, value: boolean) {
			set.call(this, value);
			latchOwners.get(this)?.("set", get.call(this) as boolean);
		},
	});
	proto.resetSessionState = function (this: SessionAdvisors, ...args: Parameters<typeof reset>) {
		reset.apply(this, args);
		latchOwners.get(this)?.("reset", get.call(this) as boolean);
	};
	latchRestore = () => {
		Object.defineProperty(proto, "autoResumeSuppressed", descriptor);
		proto.resetSessionState = reset;
		latchRestore = undefined;
	};
}

/** Restores the SessionAdvisors prototype after a test; the other seams are `vi` spies, which `restoreAllMocks` undoes. */
export function restoreConformanceSeams(): void {
	latchRestore?.();
}

/**
 * One `buildSessionContext` call under a reset site (its `inFlightToolCallIds` option): the option as it was passed
 * (undefined: absent) and the messages of the context it returned.
 */
interface Rebuild {
	inFlightToolCallIds: string[] | undefined;
	messages: readonly AgentMessage[];
}

/** One message of a rebuilt list: its journal entry, its item, or the output record it stands for. */
interface ViewRow {
	entry: string;
	markers: string[];
	output: string | undefined;
}

/** The boundary drain whose entries the loop is resolving. */
interface Drain {
	id: string;
	/** Ready (non-thunk) marked entries not yet counted as a build. */
	pending: number;
	/**
	 * The drain's own events (`boundary-drain`, builds), held until another observation or its finish: a producer
	 * notice its thunks build is offered ahead of them.
	 */
	held: Event[] | undefined;
	/** Automatic entries and `boundary-offer`s of the producer notices its thunks built. */
	offers: Event[];
}

/**
 * One public side operation: its standalone side entry (`entry`), the item its output becomes when the product records
 * it (`summary`: a compaction or branch summary, a promoted /btw answer) and, for a compaction, its provider requests.
 */
interface SideOp {
	id: string;
	entry: string;
	summary: string;
	kind: SideMove;
	opened: boolean;
	/**
	 * A compaction's requests in order: a summary window (history stream), the split turn's prefix summary
	 * (turn-prefix stream), or the display-only short summary of the kept tail, told apart by their prompt text.
	 */
	requests: { id: string; role: "window" | "turn-prefix" | "short-summary"; context: string[] }[];
	/** The background ephemeral turn's first request, parked until the `release` move answers it. */
	parked?: { request: string; stream: AssistantMessageEventStream; context: string[] };
	/**
	 * Its side requests the fake provider settled that no `model_usage` row named yet, in settle order: the session
	 * journals a request's usage right after it reads that request's settled stream (agent-session.ts 20343-20345,
	 * 21753-21759; session-maintenance.ts 5195-5204; compaction/handoff.ts 196-200).
	 */
	settled: string[];
	/** Dispose's onset came before the compaction's own start: its deferred reports carry it. */
	startedDisposed?: boolean;
	/**
	 * What first aborted a branch summary's controller: the adapter's own `abortBranchSummary()`
	 * call ({@link cancelBranchSummary}), or dispose's onset ({@link #onDisposeBegun}); a later abort leaves it.
	 */
	summaryAbort?: "cancelled" | "disposed";
	/** The background ephemeral turn's own promise, which readiness waits for until it parks. */
	running?: Promise<unknown>;
	/** Armed `memory` refused this operation's memory preparation. */
	memoryRefused?: boolean;
	/**
	 * The driven call of an operation that saves its own output inside it, before it publishes that output: a
	 * compaction, a branch summary, a /btw promotion.
	 */
	call?: DrivenCall;
	/** A compaction's scope, reported when its entry is appended and checked against the view it installs. */
	scope?: CompactionView;
	/** The compaction published (`compact-history`) where the session installed its view. */
	published?: boolean;
}

/** A compaction's summarized prefix and kept tail of the provider view, as items and as records. */
interface CompactionView {
	summarized: string[];
	kept: string[];
	/** Records of the prefix less what an earlier compaction covered and the transient mode copies. */
	recordSummarized: string[];
	/** Records of the tail, transient mode copies included: what the view after the call must hold. */
	recordKept: string[];
	/** Whether either record list holds an output record, which makes the record lists part of `compact-history`. */
	records: boolean;
	strategy: CompactionStrategy;
}

export interface ConformanceOptions {
	/** Print every event as it is applied. */
	log?: (line: string) => void;
	/**
	 * The boundary producers' setup, for named replays: active `todo`, `write`, `eval` and
	 * `read` tools, the session's eval preludes holding {@link ORACLE_PRELUDE}, and stop-time todo reminders off
	 * (`todo.remindersMax: 0`, so an unfinished todo does not restart every stopped run) while mid-run nudges stay on.
	 */
	producerTools?: boolean;
}

/**
 * One schedule's session, provider, observation seams and model state. Every public call the schedule makes goes
 * through {@link perform}; every product observation becomes at most one model event, applied at once.
 */
export class Conformance {
	session!: AgentSession;
	agent!: Agent;
	readonly events: Event[] = [];
	readonly moves: Move[] = [];
	readonly notes: string[] = [];
	failure: Failure | undefined;
	expected: State = initial();
	/** Bumped by every observation; a readiness wait wakes at its next change. */
	get progress(): number {
		return this.#progress;
	}
	set progress(value: number) {
		this.#progress = value;
		for (const wake of this.#progressWaiters.splice(0)) wake();
	}
	#progress = 0;
	readonly #progressWaiters: (() => void)[] = [];
	/** Runs started so far ({@link #onRunStart}). */
	#runOrdinal = 0;
	/** Item ids some claim named. */
	readonly #claimedIds = new Set<string>();
	/** Loop callbacks and tool executions still settling, by their promise, with their names. */
	readonly #pendingWork = new Map<Promise<unknown>, string>();
	/** Driven calls the adapter does not await, until each settles ({@link #background}). */
	readonly #backgroundCalls = new Set<{
		label: string;
		ids: readonly string[];
		startRun: number;
		work: Promise<unknown>;
	}>();
	/** The deferred redraw's schedulers logged since the previous redraw, in order. */
	readonly #redrawSchedulers: ({ kind: "acceptance"; request: string } | { kind: "run-chain" })[] = [];
	#chainRepairsSinceRedraw = 0;
	/** The control seam on `scheduler.wait` ({@link holdScheduledWait}). */
	#scheduledWaitHold: { gate: PromiseWithResolvers<void>; delay: number | undefined } | undefined;

	readonly #calls: ProviderCall[] = [];
	/**
	 * Requests the schedule's `fail` answer ended, until the Agent's error turn: the Agent settles the request's held
	 * input at that turn's first event (agent.ts 3313), so the failed `request-end` follows.
	 */
	readonly #failedEnds: ProviderCall[] = [];
	readonly #log: ((line: string) => void) | undefined;
	/** Items whose acceptance a take or live acceptance reported. */
	readonly #accepted = new Set<string>();
	/** Steering a live frame delivered: the run records it, and a refusal of the request that carries it withholds none. */
	readonly #liveDelivered = new Set<string>();
	/** Items marked ready or queued: a queued item is ready at enqueue. */
	readonly #ready = new Set<string>();
	readonly #queued = new Set<string>();
	/**
	 * The context of the last pass through `transformProviderContext`. The request is what the provider receives at
	 * handoff; the loop awaits between the two (`prepareProviderCall`, the API key, the chat span), so the pass only
	 * cross-checks it: input withdrawn meanwhile ({@link #withdrawnSincePass}) is the one difference allowed.
	 */
	#pass: string[] | undefined;
	/** Queued or delivering items the schedule's queue edits and aborts took out of the Agent since the last pass. */
	readonly #withdrawnSincePass = new Set<string>();
	/** Items an Agent queue held outside its deliverable view: withheld by a refusal or by the hold. */
	readonly #withheld = new Set<string>();
	/** Items a `refused-batch-withhold` already named. */
	readonly #withholdEmitted = new Set<string>();
	/**
	 * Own input of a request an accepted terminal refusal refused: the session records it held in place, or returns it
	 * held to its queue, so the explicit request that releases it carries it as input.
	 */
	readonly #heldInPlace = new Set<string>();
	/**
	 * Built boundary records the loop discarded under the run's refusal: the session gives them back held to their source
	 * (agent-session.ts 3842-3850, `#returnDrainedAsides`), so they reach the transcript only with an accepted carrier.
	 */
	readonly #heldAsides = new Set<string>();
	/** The text each user-text entry was sent with: the product's raw text, which queue edits match. */
	readonly #texts = new Map<string, string>();
	/** Background items by their delivery route, for the no-turn record route the session takes for them. */
	readonly #sources = new Map<string, "irc" | "yield">();
	/** A user interrupt was sent and no turn has ended on its own since (the session's auto-resume suppression). */
	#interruptInEffect = false;
	/** A `session.prompt` call is in its setup: it has not claimed a run yet and has not settled. */
	#promptPending = false;
	#run: RunView | undefined;
	#nextItem = 1;
	#nextRequest = 1;
	#nextContinuation = 1;
	#nextPreparation = 1;
	#pendingControl: string | undefined;
	#armed: ArmedSource | undefined;
	/** Armed `late`: the refusal callback of the request it armed, fired once that request's run has ended. */
	#lateRefusal: (() => void) | undefined;
	/** A deferred arm, the written and unaccepted request it bound to, and the move that armed it. */
	#deferredArm: { source: DeferredSource; call: ProviderCall; move: number } | undefined;
	/** The request a deferred classifier arm answered, until its refused reply's `message_end` reports the refusal. */
	#classifierCall: ProviderCall | undefined;
	/**
	 * Refusal reports the session is writing: each classifier refusal's custom entry is followed on the journal tail by
	 * the report file's real write, which every later save of that tail waits for ({@link #refusalReportsPending}).
	 */
	readonly #refusalReports: { file: string; deadline: number }[] = [];
	/** A prompt-setup usage denial the adapter fired; the prompt's rejection with that denial reports it. */
	#setupRefusal: "usage-preflight" | undefined;
	/**
	 * Session refusals reported accepted (`target:"none"`): they advance the session's hold generation, not the Agent's
	 * public refusal count, so the cross-check adds them.
	 */
	#sessionRefusals = 0;
	#refusals = 0;
	#lastGeneration = 0;
	#lastCostCapRefusal: unknown;
	readonly #yieldKinds = new Set<string>();
	/** The boundary drain whose entries the loop is resolving, until its next observation finishes it. */
	#drain: Drain | undefined;
	#nextDrain = 1;
	#nextNotice = 1;
	/** A committed preparation until the Agent queues its delivery; a delivery that never comes released its claim. */
	#commit: { claim: string; lane: "steer" | "followUp"; ids: string[] } | undefined;
	readonly #directives = new Map<string, string[]>();
	#nextDerived = 1;
	/** Notice texts seen, and each notice object the session made, by its item. */
	readonly #noticeTexts = new Set<string>();
	readonly #noticeMessages = new WeakMap<object, string>();
	/** The derived companions {@link #deriveNotices} named: input of their owner, never a queued batch's own. */
	readonly #companions = new Set<string>();
	/**
	 * Vibe and plan mode context companions: the session keeps them in the provider view and never records them
	 * (agent-session.ts `isOneRunInstruction`), so they are no persisted record a compaction covers.
	 */
	readonly #providerModes = new Set<string>();
	/**
	 * Output records the adapter reported (`reply-record`, `tool-record`, `tool-context`, terminal records), by the
	 * reply's request (`reply:rN`), the result's tool call (`tool:<id>`) or the message's saved key (see
	 * {@link #outputOf}): an assistant message, tool result or tool batch context names its record wherever it appears.
	 */
	readonly #outputs = new Map<string, string>();
	/** The request whose reported reply or terminal record made each tool call. */
	readonly #toolCalls = new Map<string, string>();
	#nextOutput = 1;
	readonly #outputIds = new Set<string>();
	/** The records and messages each persistence key seen at a `message_end` or a save stood for ({@link #checkPersistenceKey}). */
	readonly #persistenceKeys = new Map<string, { record: string; message: AgentMessage }[]>();
	/** Records an earlier compaction's `recordSummarized` covered: a later prefix starts after them. */
	readonly #covered = new Set<string>();
	/**
	 * Item IDs of the input `message_end`s of one settlement (a send, a held settlement, kept live steering) and its
	 * outcome, read at its first event, reported as one `input-settled` before the next observation.
	 */
	#inputBatch: { ids: string[]; outcome: SettleOutcome } | undefined;
	/**
	 * The main loop's stream (the one `agentLoop` or `agentLoopContinue` returned for the Agent's own stream function),
	 * and while such a call runs, the first non-assistant stream that pushed inside it.
	 */
	#loopStream: object | undefined;
	#loopOpening: { stream: object | undefined } | undefined;
	/** The config of that loop: its `isUndeliveredQueuedMessage` predicate reads the marks of its input pushes. */
	#loopConfig: AgentLoopConfig | undefined;
	/** Turn assignments of heard loops not yet settled by the session's next `agent_pause` or `agent_end`. */
	readonly #settlements: boolean[] = [];
	/** The binding each journal entry was reported with (`entry-appended`, `entry-bound`), for hydrated rows. */
	readonly #entryBindings = new Map<string, Binding>();
	/**
	 * Appended rows waiting for their entry tag (`entry-bound`), with the save that follows their binding and the
	 * restoration that saved them, if any.
	 */
	readonly #pendingBindings: { entry: string; journal: Journal; restoredFor?: string }[] = [];
	/** Records the restoration running now saved, for its `acceptance-restored{saved}`. */
	readonly #restorationSaves: string[] = [];
	/** Unmarked live input the session tags with its journal entry after the append: directives and notices. */
	readonly #unmarked: { message: object; id: string }[] = [];
	/** {@link #resolveBindings} is reporting a binding: its own events pass the pending check. */
	#resolving = false;
	/** Latch writes by source and frame chain, for the startup self-test. */
	readonly latchSites: { source: LatchSource; chain: string }[] = [];
	/** Order of the first input push, transport call and subscriber event, for the startup self-test. */
	readonly emissionOrder: string[] = [];
	/**
	 * The restorations and deferred redraws observed, with the request each named, for the startup self-test: kept
	 * apart from the event list, which a model rejection ends.
	 */
	readonly restorations: { request: string; ids: string[] }[] = [];
	readonly redraws: { scheduler: "acceptance" | "run-chain"; request?: string }[] = [];
	/**
	 * `session.abort` calls and reset moves so far: a prompt the session drops after one of them came since its entry
	 * had its setup cancelled by it.
	 */
	#cancels = 0;
	/** Depth of the queue-drain pauses the instance wrapper on `withQueueDrainPaused` saw open. */
	#drainPauses = 0;
	/** The outermost pause's teardown settled and its fall has not been reported yet ({@link #drainFall}). */
	#drainFallPending = false;
	/**
	 * Reports a running rewind's `transcript-reset`: the rewind lands at the end of the teardown of `abortForRewind`'s own
	 * queue-drain pause, before that pause ends and before a whole rewind's move.
	 */
	#rewindLanded: (() => void) | undefined;
	/** `abortForRewind` was called and opens its queue-drain pause in the same synchronous step. */
	#rewindPauseNext = false;
	/**
	 * Reports a failed switch's rollback reset: the session restores its file, leaf, transcript and queues synchronously
	 * before it reconnects its Agent listener, and a queued drain may claim right after that reconnect.
	 */
	#rollback: (() => void) | undefined;
	/**
	 * Records of the persisted branch the transcript the last rebuilding reset reported leaves out: what a compaction
	 * summarized, and what the rebuild drops (a retry-recovered turn, a saved empty error, a mode context custom).
	 */
	readonly #rebuildDropped = new Set<string>();
	/** The current transition's rebuilds, in call order. */
	readonly #rebuilds: Rebuild[] = [];
	/** The journal entry the current navigation or branch call was given (the model's `targetEntry`). */
	#targetEntry: string | undefined;
	/**
	 * The session's own Agent listener (`#handleAgentEvent`, subscribed in its constructor) is subscribed: new, switch
	 * and foreground compaction unsubscribe it for their abort, and the session forwards none of the events that abort
	 * settles until it subscribes the same listener again (`session-connection`).
	 */
	#connected = true;
	/** Disconnects so far; a call an abort ends while disconnected records the current one. */
	#disconnects = 0;
	/** The test extension's API, captured by its factory. */
	#extension: ExtensionAPI | undefined;
	/** Appends the extension entry at the next `message_end` the session forwards ({@link appendEntryAtNextMessageEnd}). */
	#appendAtMessageEnd = false;
	/** That listener, matched by identity at every later subscribe. */
	#sessionListener: ((event: AgentEvent) => void) | undefined;
	/**
	 * Driven void calls in flight that can save their own input before its provenance is reported (deliverIrcMessage;
	 * followUp and sendUserMessage on an idle session), with their input and the call-tagged saves no fold or
	 * emission has named yet.
	 */
	readonly #drivenCalls: DrivenCall[] = [];
	#nextCall = 1;
	#nextRefusal = 1;
	/** Terminal refusal rows (the refused turn's `errorDispatchRefused` empty error) by message, with their refusal. */
	readonly #refusalRows = new WeakMap<object, string>();
	/** The last refusal turn that ended before the adapter reported its refusal (the cost gate's). */
	#unboundRow: AgentMessage | undefined;
	/** Tool calls a classifier refusal named, with its request: their synthetic results are refused tool records. */
	readonly #classifierCalls = new Map<string, string>();
	/** Reported errored replies with the error ID an `auto_retry_start` names the one it retries by. */
	readonly #failedReplies: { id: string; errorId: number | undefined }[] = [];
	/**
	 * `auto_retry_start`s whose failed reply's run had not settled, by that reply's saved key: the session schedules a
	 * retry while it handles the loop's `agent_end`, whose listener runs before the adapter's, so they follow the
	 * settlement that same `agent_end` makes.
	 */
	#retriesHeld: { key: string; preserveFailedTurn: boolean }[] = [];
	/** The request of the tool results the last `message_end` reported: a tool batch's context message follows them. */
	#batchRequest: string | undefined;
	/** The last run that settled: a retry's run can replace {@link #run} before a later check (see {@link #errorAfterMoveTag}). */
	#settledRun: RunView | undefined;
	/** Called when a provider call opens (see {@link #answeringInjectedTurns}). */
	#onCallOpened: (() => void) | undefined;
	/** Each prompt's claimed group of notices (by text) and owner, in claim order. */
	readonly #noticeGroups: { owner: string; notices: Map<string, string> }[] = [];
	/** The schedule's `enter long` seeded the history snapcompact needs. */
	#seeded = false;
	/**
	 * Person prompts' public callback counts (`input-result`) and the abort and reset count at their entry
	 * ({@link #cancels}).
	 */
	readonly #submissions = new Map<string, { queued: number; admitted: number; claimed: boolean; cancels: number }>();
	/**
	 * Prompts the session handed back through `promptDropped`, by item: the product frames of the callback's stack,
	 * whether the cost gate's setup refusal came with it, the hand-back's reason when it gave one, and the items of the
	 * follow-ups it handed back with the prompt.
	 */
	readonly #drops = new Map<string, { stack: string; refused: boolean; reason?: string; followUps?: string[] }>();
	readonly #directiveMessages = new WeakMap<object, string>();
	/**
	 * A resume whose entry waits for the arm the product takes: a textless continue (a control) or the
	 * manual-continue directive sent as an explicit synthetic prompt. `generation` is the model's at the call.
	 */
	#pendingResume: { id: string; generation: number } | undefined;
	/**
	 * Post-compaction continuations the session scheduled (`#scheduleCompactionContinuation`, agent-session.ts 8398) and
	 * has not built yet, oldest first, with their trigger; and the one built, with its fresh identity and the eager
	 * nudges built for it, until the session prompts with it.
	 */
	readonly #autoScheduled: AutoTrigger[] = [];
	#autoBuilt: { id: string; trigger: AutoTrigger; nudges: readonly object[] } | undefined;
	/** The continuation prompts' texts: a payload copy is named by its place among them, never two in one payload. */
	readonly #autoTexts = new Set<string>();
	/** The continuation prompts' identities: a request's new input names one only after its loop emitted it. */
	readonly #autoIds = new Set<string>();
	/** The test extension answers the next `session_stop` with a continuation. */
	#stopHookArmed = false;
	/**
	 * Session-stop continuation sources (`hidden-queue`) in the session's private next-turn queue, oldest first. They are
	 * no items until a prompt takes them (`hidden-take`, fresh claim IDs); the product drops them at every abort and at
	 * every reset other than tree navigation and a rolled-back switch.
	 */
	#hiddenPending: string[] = [];
	#nextClaim = 1;
	/** Explicit input entries: a prompt that takes hidden next-turn records names its explicit input as their owner. */
	readonly #explicit = new Set<string>();
	/** The path each text entry was reported with (its setup guard follows it), checked at its first observation. */
	readonly #paths = new Map<string, EntryPath>();
	/**
	 * The current model ID of each reloaded record, by the item ID its content marker names: navigation and switch
	 * reload records with fresh IDs (`transcript-reset.load`).
	 */
	readonly #aliases = new Map<string, string>();
	#nextLoad = 1;
	/** Each reload alias's load number: a request of a run that started before it keeps the original ID ({@link #aliasOf}). */
	readonly #aliasLoads = new Map<string, number>();
	/** Model session identity of each product session ID entered; the first session is the model's `main`. */
	readonly #sessionIds = new Map<string, string>();
	#modelSession = "main";
	/** Session files `newSession` and `switchSession` left, newest last: `reset switch` returns to the newest. */
	readonly #leftFiles: string[] = [];
	/** The held records each left session parked, by model session ID. */
	readonly #parked = new Map<string, Set<string>>();
	/** Storage existence last reported per session file (`session-file`). */
	readonly #fileReported = new Map<string, boolean>();
	/** The leaf the last `navigateTree` left, for `reset navigate-back`. */
	#navigatedFrom: string | undefined;
	/** A session file with a malformed header: switching to it fails and rolls back. */
	#malformedFile = "";
	/** The side operation whose requests the fake side provider answers. */
	#sideOp: SideOp | undefined;
	/** The background ephemeral turn (`ephemeral-hold`) until its call settles; it outlives the move that started it. */
	#heldOp: SideOp | undefined;
	/** A live answer is claiming steering for the in-flight response: its dequeue is a live take. */
	#liveTaking = false;
	/** The steering the live take dequeued (its `prepare-live` IDs). */
	#liveTaken: string[] = [];
	/** The live frame whose acceptance the Agent reports through `onInputSent`. */
	#liveFrame: { request: string; ids: string[]; context: string[] } | undefined;
	/** Every live frame written, with its steering: kept live steering settles with its frame ({@link #onInputEmitted}). */
	readonly #liveFrames: { request: string; ids: string[] }[] = [];
	/** Live input the provider declined, which the run sends at its next boundary (`prepare-deferred-live`). */
	#declined: string[] = [];
	#nextSide = 1;
	/** Summary items by their summary text: a compaction's or branch summary's text can repeat other items' markers. */
	readonly #summaries = new Map<string, string>();
	/** /btw answers a promotion recorded: assistant messages that are items (`derived` kind btw-answer). */
	readonly #answers = new Set<string>();
	/**
	 * The side requests of a compaction in flight, applied in order once its entry is appended: its `side-call` names
	 * the strategy and the summarized prefix and kept tail, which only the compaction entry shows.
	 */
	#deferred: Event[] | undefined;
	/** `produce recall`: the next marked prompt's system-prompt preparation carries a memory-recall notice. */
	#recallArmed = false;
	/** `pass park`: the next model-call pass waits in the adapter's hook. */
	#parkNext = false;
	/** Lets the parked pass go on: `pass release`, `settle`, or the run's abort. */
	#parkedPass: (() => void) | undefined;
	/** The session has the boundary producers' tools ({@link ConformanceOptions.producerTools}). */
	readonly #producerTools: boolean;
	/** The dispose move, from its start ({@link #startDispose}). */
	#dispose: DisposeState | undefined;
	/** `beginDispose` is running: the Agent's full clear inside it reports no queue operation. */
	#beginningDispose = false;
	/** The dispose pause a named row armed ({@link armDisposePause}). */
	#disposePause: DisposePause | undefined;
	/** Refused calls in flight ({@link #refusedCall}). */
	readonly #refusedCalls: RefusedCapture[] = [];
	#nextRefused = 1;
	/** The session send the test extension's `sendMessage` made last (`trackExtensionSend`, runtime-init.ts 81). */
	#extensionSend: Promise<unknown> | undefined;
	/** The send failures the extension host reported (`reportSendError`, runtime-init.ts 105-107), in order. */
	readonly sendErrors: { action: string; error: Error }[] = [];
	/** The next tracked tool execution waits on this hold ({@link holdNextToolExecution}). */
	#toolHold:
		| { reached: PromiseWithResolvers<void>; aborted: PromiseWithResolvers<void>; gate: PromiseWithResolvers<void> }
		| undefined;
	/** The next refusal report's write waits on this hold ({@link holdNextReportWrite}); `claimed` once its report began. */
	#reportHold: { claimed: boolean } | undefined;
	/** The next usage check before a model call waits on this hold ({@link holdNextUsageCheck}). */
	#usageHold: { reached: PromiseWithResolvers<void>; gate: PromiseWithResolvers<void> } | undefined;
	/** The next side request parks on this hold until its release ({@link holdNextSideRequest}). */
	#sideRequestHold: { reached: PromiseWithResolvers<string>; gate: PromiseWithResolvers<void> } | undefined;

	constructor(options: ConformanceOptions = {}) {
		this.#log = options.log;
		this.#producerTools = options.producerTools === true;
		const conformance = this;
		// The session hands the Agent its aside provider and registers its model-call hooks while it is constructed,
		// so these seams go in first. The first hook the session registers runs first in every pass: it sees the
		// request's input before any session hook can refuse it.
		const setAsideMessageProvider = Agent.prototype.setAsideMessageProvider;
		vi.spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementation(function (this: Agent, provider) {
			setAsideMessageProvider.call(this, provider && conformance.#wrapAsides(provider));
		});
		const addBeforeModelCallHook = Agent.prototype.addBeforeModelCallHook;
		let first = true;
		vi.spyOn(Agent.prototype, "addBeforeModelCallHook").mockImplementation(function (this: Agent, hook) {
			if (!first) return addBeforeModelCallHook.call(this, hook);
			first = false;
			return addBeforeModelCallHook.call(this, (signal, context, onRefusal) => {
				conformance.#onPassStart(context);
				return hook(signal, context, onRefusal);
			});
		});
		// The session subscribes its `#handleAgentEvent` to the Agent in its constructor (agent-session.ts 4522), a stable
		// function object: a later subscribe of that listener is the reconnect (9687) and the unsubscribe returned for it
		// the disconnect. Other listeners (the SDK's, advisors', the adapter's own) pass through. A failed switch restores
		// the session before this reconnect and a queued drain may claim right after it, so its rollback reset goes here.
		const subscribe = Agent.prototype.subscribe;
		vi.spyOn(Agent.prototype, "subscribe").mockImplementation(function (this: Agent, listener) {
			const unsubscribe = subscribe.call(this, listener);
			if (conformance.#sessionListener === undefined && listener.name === "#handleAgentEvent")
				conformance.#sessionListener = listener;
			else if (listener !== conformance.#sessionListener) return unsubscribe;
			else {
				const rollback = conformance.#rollback;
				conformance.#rollback = undefined;
				rollback?.();
				conformance.#onConnection(true);
			}
			let subscribed = true;
			return () => {
				if (subscribed) {
					subscribed = false;
					conformance.#onConnection(false);
				}
				unsubscribe();
			};
		});
	}

	#onConnection(connected: boolean): void {
		this.progress++;
		this.#connected = connected;
		if (!connected) this.#disconnects++;
		this.#apply({ type: "session-connection", connected });
	}

	/**
	 * A latch write of the session's own SessionAdvisors: every `autoResumeSuppressed` set and every `resetSessionState`,
	 * with the value after it, whether or not it changed. Its source is the one site-table row the
	 * frame chain matches; its call, the driven call whose store it runs in. No row, two
	 * rows or no store fails the run as HARNESS with the chain.
	 */
	#onLatch(kind: "set" | "reset", value: boolean): void {
		this.progress++;
		const frames = productFrames();
		const chain = chainOf(frames);
		const resets = kind === "reset" ? resetSites(frames) : [];
		const sources: LatchSource[] =
			kind === "reset"
				? resets.map(() => "reset" as const)
				: SETTER_SITES.filter(site => site.matches(frames)).map(site => site.source);
		if (sources.length !== 1) {
			this.#fail(
				"HARNESS",
				`latch ${kind} matches ${sources.length ? sources.join(", ") : "no site row"}: ${chain}`,
			);
			return;
		}
		const source = sources[0]!;
		const call = callScope.getStore();
		if (!call?.kind) {
			const open = this.#drivenCalls.map(candidate => `${candidate.id}:${candidate.kind ?? "-"}`).join(",");
			this.#fail("HARNESS", `latch ${kind} (${source}) outside a driven call: ${chain}; open calls [${open}]`);
			return;
		}
		this.latchSites.push({ source, chain });
		this.#apply({
			type: "wake-gate",
			gate: "autoResumeSuppressed",
			value,
			source,
			call: call.id,
			kind: call.kind,
			open: call.open,
			...((source === "prompt" || source === "retry") && call.entry !== undefined ? { entry: call.entry } : {}),
			...(resets[0] ? { resetKind: resets[0].resetKind } : {}),
		} as Event);
	}

	/**
	 * The session's own `agent_pause` or `agent_end` (agent-session.ts 8691-8701, 8774-8775): it follows the turn
	 * assignment of every heard loop that ended before it (7514), reported as `turn-settlement{assigned}`. A transition
	 * that closes such a loop silently reports it at its `transcript-reset` instead.
	 */
	#settleTurns(): void {
		for (const assigned of this.#settlements.splice(0)) this.#apply({ type: "turn-settlement", assigned });
	}

	/**
	 * Binds the latch seams to the session's own SessionAdvisors (agent-session.ts 4278), read once through the public
	 * `advisorCatchup` getter, which reaches it synchronously; the prototype wraps act for that instance only.
	 */
	#bindAdvisors(): void {
		const proto = SessionAdvisors.prototype;
		const catchup = Object.getOwnPropertyDescriptor(proto, "catchupAdvisors");
		let advisors: object | undefined;
		if (catchup?.get) {
			const get = catchup.get;
			Object.defineProperty(proto, "catchupAdvisors", {
				...catchup,
				get(this: SessionAdvisors) {
					advisors = this;
					return get.call(this);
				},
			});
			try {
				void this.session.advisorCatchup;
			} finally {
				Object.defineProperty(proto, "catchupAdvisors", catchup);
			}
		}
		if (!advisors) {
			this.#fail("HARNESS", "the session's SessionAdvisors is not reachable through `advisorCatchup`");
			return;
		}
		latchOwners.set(advisors, (kind, value) => this.#onLatch(kind, value));
		installLatchSeams();
	}

	static #selfTestRun: Promise<string | undefined> | undefined;

	/**
	 * The startup self-test, once per process: the session's extension runner holds the test extension and nothing else
	 * (a conformance session loads no extension from the environment), one known latch write per site-table row must
	 * match its row, a plain prompt must show its input push, then its transport call, then the subscriber's event, and a
	 * live branch then the acceptance after it must restore the run's chain under that accepting request, and its one
	 * deferred redraw must name that request as its first scheduler: the acceptance's store reaches both queued
	 * callbacks. Last, the readiness classifier must call an open run with no boundary and nothing pending LOST. Returns
	 * what failed,
	 * with the Bun version, or undefined.
	 */
	static selfTest(): Promise<string | undefined> {
		Conformance.#selfTestRun ??= Conformance.#runSelfTest();
		return Conformance.#selfTestRun;
	}

	static async #runSelfTest(): Promise<string | undefined> {
		// `createExtensionSession` names its one inline extension so (t-agent-session-7.ts 116).
		const expected = ["test-extension"];
		const extensions = await Conformance.#selfTestScenario([], c => {
			const loaded = c.session.extensionRunner?.getLoadedExtensions().map(extension => extension.path) ?? [];
			return JSON.stringify(loaded) === JSON.stringify(expected)
				? undefined
				: `loaded [${loaded.join(",")}], expected [${expected.join(",")}]`;
		});
		if (extensions) return `extensions: ${extensions} (Bun ${Bun.version})`;
		const prompt: Move = { type: "enter", route: "prompt" };
		const interrupt: Move = { type: "queue", op: "interrupt" };
		const rows: { source: LatchSource; moves: Move[] }[] = [
			{ source: "prompt", moves: [prompt] },
			{ source: "abort", moves: [prompt, interrupt] },
			{ source: "resume", moves: [prompt, interrupt, { type: "control", route: "resume" }] },
			{ source: "queue-user", moves: [prompt, { type: "enter", route: "followUp" }] },
			{ source: "followUps", moves: [{ type: "enter", route: "followUps" }] },
			{ source: "retry", moves: RETRY_SELF_TEST },
			{ source: "navigate-keep", moves: [prompt, interrupt, { type: "reset", kind: "rewind-to" }] },
			{ source: "reset", moves: [prompt, { type: "answer", outcome: "done" }, { type: "reset", kind: "navigate" }] },
		];
		for (const row of rows) {
			const failure = await Conformance.#selfTestScenario(row.moves, c =>
				c.latchSites.some(site => site.source === row.source) ? undefined : `no ${row.source} latch write`,
			);
			if (failure) return `${row.source} row: ${failure} (Bun ${Bun.version})`;
		}
		const order = await Conformance.#selfTestScenario([prompt], c =>
			c.emissionOrder.join(",") === "push,transport,subscriber" ? undefined : `order ${c.emissionOrder.join(",")}`,
		);
		if (order) return `input emission: ${order} (Bun ${Bun.version})`;
		const restored = await Conformance.#selfTestScenario([prompt, { type: "reset", kind: "branch" }], c => {
			const [restoration, ...more] = c.restorations;
			if (!restoration || more.length > 0) return `${c.restorations.length} restorations after one acceptance`;
			const take = c.events.findLast((event): event is Extract<Event, { type: "take" }> => event.type === "take");
			if (take?.request !== restoration.request)
				return `the restoration names ${restoration.request}, its acceptance ${take?.request}`;
			const [redraw, ...others] = c.redraws;
			if (!redraw || others.length > 0) return `${c.redraws.length} deferred redraws after one restoration`;
			return redraw.scheduler === "acceptance" && redraw.request === restoration.request
				? undefined
				: `the deferred redraw's first scheduler is ${redraw.scheduler} ${redraw.request}, the restoration ${restoration.request}`;
		});
		if (restored) return `restoration: ${restored} (Bun ${Bun.version})`;
		const keys = Conformance.#persistenceKeyCheck();
		if (keys) return `persistence keys: ${keys} (Bun ${Bun.version})`;
		const lost = Conformance.#readinessCheck();
		return lost && `readiness: ${lost}`;
	}

	/**
	 * The persistence-key assertion on constructed replies, with no session: two records
	 * with one key and different content pass, as the product saves both (agent-session.ts 6343-6364); a planted twin
	 * with the same key and the same content fails the run as HARNESS.
	 */
	static #persistenceKeyCheck(): string | undefined {
		const conformance = new Conformance();
		try {
			const first = reply([{ type: "text", text: "Reply to r2" }], "stop");
			conformance.#checkPersistenceKey(first, "a03", "save");
			conformance.#checkPersistenceKey(
				{ ...first, content: [{ type: "text", text: "Reply to r4" }] },
				"a07",
				"save",
			);
			if (conformance.failure) return `one key with different content failed: ${conformance.failure.detail}`;
			conformance.#checkPersistenceKey(
				{ ...first, content: [{ type: "text", text: "Reply to r2" }] },
				"a09",
				"save",
			);
			const failure = conformance.failure as Failure | undefined;
			return failure?.class === "HARNESS" && failure.detail.includes("share one persistence key")
				? undefined
				: `a planted twin of one key and content gave: ${failure ? `${failure.class} ${failure.detail}` : "no failure"}`;
		} finally {
			vi.restoreAllMocks();
		}
	}

	/** The readiness classifier on four constructed states, with no session and no product hook. */
	static #readinessCheck(): string | undefined {
		const open: ReadinessState = {
			runClaimed: true,
			openCall: false,
			parkedPass: false,
			parkedSide: false,
			runPending: [],
			setupPending: [],
			redrawPending: [],
			idleSettled: false,
		};
		const rows: [ReadinessState, Readiness][] = [
			[open, "lost"],
			[{ ...open, openCall: true }, "ready"],
			[{ ...open, parkedPass: true }, "ready"],
			[{ ...open, runPending: ["syncContextBeforeModelCall"] }, "pending"],
		];
		for (const [state, expected] of rows) {
			const got = readiness(state);
			if (got !== expected) return `${JSON.stringify(state)} is ${got}, not ${expected}`;
		}
		return undefined;
	}

	static async #selfTestScenario(
		moves: readonly Move[],
		check: (conformance: Conformance) => string | undefined,
	): Promise<string | undefined> {
		const conformance = await Conformance.create();
		try {
			for (const move of moves) await conformance.perform(move);
			await conformance.settle();
			return conformance.failure?.class === "HARNESS" ? conformance.failure.detail : check(conformance);
		} finally {
			await disposeTestSessions();
			vi.restoreAllMocks();
			restoreConformanceSeams();
		}
	}

	/** A conformance session whose test extension can answer one `session_stop` with a continuation (move `stop-hook`). */
	static async create(options: ConformanceOptions = {}): Promise<Conformance> {
		const conformance = new Conformance(options);
		const producerTools = options.producerTools
			? [
					namedTool("todo"),
					namedTool("write"),
					// The eval tool notes a call into its prelude the way a real prelude call does (preludes.ts
					// `noteEvalPreludesNamed`, `invokeEvalPrelude`).
					namedTool("eval", () => conformance.session.noteEvalPreludeCall(ORACLE_PRELUDE.name)),
					namedTool("read"),
				]
			: [];
		const tools = [probeTool, contextProbeTool, ...producerTools].map(tool => conformance.#tracked(tool));
		const test = await createExtensionSession(
			pi => {
				conformance.#extension = pi;
				pi.on("session_stop", event => conformance.#onSessionStop(event.last_assistant_message));
			},
			{
				sessionManager: "persisted",
				tools,
				// A one-token tail lets manual compaction summarize the few short records a schedule makes. The harness
				// turns automatic retry off; it is on here so a `fail` answer reaches it, with a zero delay, because the
				// retry's backoff (utils async.ts `sleepLong`) spins on the mocked `scheduler.wait` until its monotonic
				// deadline.
				settings: {
					"retry.enabled": true,
					"retry.usageAwareFallback": true,
					"retry.baseDelayMs": 0,
					"compaction.keepRecentTokens": 1,
					...(options.producerTools ? { "todo.remindersMax": 0 } : {}),
					// Spotlight compaction would reach an atomic journal batch, outside the domain.
					"spotlight.experiment.enabled": false,
				},
				agent: {
					streamFn: conformance.#stream,
					convertToLlm,
					transformProviderContext: context => {
						conformance.#onPass(context);
						return context;
					},
					// A tool's context carries the loop's passive-context sink, as the SDK's session gives it (sdk.ts
					// 4441-4458); the harness builds its Agent without one.
					getToolContext: toolCall =>
						new ToolContextStore(() => ({
							sessionManager: conformance.session.sessionManager,
							modelRegistry: conformance.session.modelRegistry,
							model: conformance.agent.state.model,
							isIdle: () => !conformance.session.isStreaming,
							hasQueuedMessages: () => conformance.session.queuedMessageCount > 0,
							abort: () => {
								void conformance.session.abort({ reason: USER_INTERRUPT_LABEL });
							},
						})).getContext(toolCall, true),
				},
				// The side-turn tool factory gives an ephemeral turn with read tools the probe tool, so a background
				// turn has a second round, before which it checks its session again.
				config: {
					sideStreamFn: conformance.#side,
					sideTools: { names: () => ["probe"], create: () => ({ tools: [probeTool] }) },
					// With no registry, the first head fold after a committed reset rebuilds the Agent's tools from an
					// empty one (session-tools.ts 2420, 1959-1962, 2074-2077); the registry keeps them.
					toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
					...(options.producerTools ? { getEvalPreludes: () => [ORACLE_PRELUDE] } : {}),
				},
			},
		);
		conformance.session = test.session;
		conformance.agent = test.agent;
		if (conformance.#sessionListener === undefined)
			conformance.#fail("HARNESS", "the session subscribed no `#handleAgentEvent` listener to its Agent");
		if (conformance.session.isSpotlightCompactionAvailable())
			conformance.#fail("HARNESS", "spotlight compaction is available despite the pinned setting");
		conformance.#bindAdvisors();
		// The extension actions print mode binds (runtime-init.ts 58-219): the test extension's `appendEntry` among them.
		// The host's send observer and error report show what a send through the extension did.
		await initializeExtensions(conformance.session, {
			reportSendError: (action, error) => {
				conformance.sendErrors.push({ action, error });
				conformance.#note(`${action} failed: ${error.message}`);
			},
			reportRuntimeError: error => conformance.#note(`extension error: ${error.error}`),
			trackExtensionSend: task => {
				conformance.#extensionSend = task;
			},
		});
		conformance.#sessionIds.set(test.sessionManager.getSessionId(), "main");
		conformance.#malformedFile = harnessDir().join(`malformed-${Bun.randomUUIDv7()}.jsonl`);
		await Bun.write(conformance.#malformedFile, '{"type":"message"}\n');
		conformance.#lastCostCapRefusal = conformance.session.costCapRefusal;
		conformance.#installSeams();
		conformance.session.setPromptDropped(prompt => conformance.#onPromptDropped(prompt));
		// Message events come as the session forwards them, after its own handling (it stamps an abort's error ID and
		// queues the save first, agent-session.ts 6923-7068): a reconnect re-adds the session's Agent listener after the
		// adapter's, so the Agent's own order would differ from then on.
		conformance.session.subscribe(event => {
			if (event.type === "message_end") {
				// The session queued this message's save before forwarding it: an entry appended now precedes the save.
				if (conformance.#appendAtMessageEnd) {
					conformance.#appendAtMessageEnd = false;
					conformance.#appendExtensionEntry();
				}
				conformance.#onMessageEnd(event.message);
			} else if (event.type === "agent_end" || event.type === "agent_pause") conformance.#settleTurns();
			else if (event.type === "transcript_rewritten") conformance.#onTranscriptRewritten();
			else if (event.type === "auto_retry_start") conformance.#onRetryStart(event.errorId, event.preserveFailedTurn);
			else if (event.type === "auto_retry_end") conformance.#onRetryEnd(event.retryErrors ?? []);
		});
		return conformance;
	}

	/**
	 * The test extension's `session_stop` answer: once armed, a continuation with a fresh marked source, which the session
	 * queues as hidden next-turn input without authority (`customType: "session-stop-continuation"`,
	 * agent-session.ts:8325-8335): `hidden-queue`, which creates no item. The session discards any answer to a stop whose
	 * reply is a refusal (agent-session.ts:8306-8308), so the extension answers only other stops; otherwise the adapter
	 * would report a source the product never queued.
	 */
	#onSessionStop(last: unknown): { continue: true; additionalContext: string } | undefined {
		if (!this.#stopHookArmed) return undefined;
		const refused =
			typeof last === "object" &&
			last !== null &&
			"stopReason" in last &&
			last.stopReason === "error" &&
			"errorDispatchRefused" in last &&
			last.errorDispatchRefused === true;
		if (refused) return undefined;
		this.#stopHookArmed = false;
		const id = this.#newItem();
		this.#hiddenPending.push(id);
		this.#apply({ type: "hidden-queue", id, content: "custom", customType: "session-stop-continuation" });
		return { continue: true, additionalContext: `Stop hook ${marker(id)}` };
	}

	/** Registers an unmarked session-written text as standing for item `id` at its next occurrence. */
	#directiveOf(text: string, id: string): void {
		const ids = this.#directives.get(text) ?? [];
		ids.push(id);
		this.#directives.set(text, ids);
	}

	/**
	 * A direct prompt's derived companions, prepended to its claim group: magic-keyword notices
	 * (`#createMagicKeywordNotices`, custom `<keyword>-notice`), the active mode's context and the prompt's
	 * memory-recall notice (`#promptWithMessage`, `#prepareAgentStart`). Each is `derived` of its kind and custom type,
	 * owned by the prompt's marked input, with the direct-setup expiry `drop` and the display flag the session built it
	 * with (a plan or vibe copy is hidden); the custom type is what makes a plan or vibe copy provider-mode custody. A
	 * companion carries no marker and every prompt's has the same text, so it is named by the claimed group it belongs
	 * to: by object identity
	 * in the session's own lists, else by its place among the groups (see {@link #nameNotices}).
	 */
	#deriveNotices(messages: readonly AgentMessage[]): void {
		// The owner is the first message with an identity: a marker under its current model ID (a taken stop
		// continuation's claim ID), or the resume directive.
		const owner = messages
			.map(message => this.#directiveMessages.get(message) ?? messageMarkers([message])[0])
			.map(id => id && (this.#aliases.get(id) ?? id))
			.find(id => id !== undefined);
		const group = { owner: owner ?? "", notices: new Map<string, string>() };
		for (const message of messages) {
			if (message.role !== "custom" || markersIn(message).length > 0) continue;
			const kind =
				derivedKinds.get(message.customType) ?? (message.customType.endsWith("-notice") ? "keyword" : undefined);
			if (kind === undefined) continue;
			if (owner === undefined) {
				this.#fail("SEAM", `derived ${message.customType} with no marked owner in its prompt`);
				return;
			}
			const id = `d${String(this.#nextDerived++).padStart(2, "0")}`;
			const text = textOf(message.content);
			this.#noticeTexts.add(text);
			this.#noticeMessages.set(message, id);
			this.#companions.add(id);
			this.#unmarked.push({ message, id });
			if (
				message.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE ||
				message.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE
			)
				this.#providerModes.add(id);
			group.notices.set(text, id);
			this.#apply({
				type: "derived",
				id,
				owner,
				kind,
				customType: message.customType,
				display: message.display,
				expiry: "drop",
			});
		}
		if (group.notices.size > 0) this.#noticeGroups.push(group);
	}

	/**
	 * Names the unnamed notices of a token list by their owner group. A group's companions sit right around its owner
	 * (keyword and mode notices before it, a memory-recall notice after it), so a keyword or mode notice takes, in order:
	 * the group of the owner right after its run, the group of the last owner before it, then the group after that owner
	 * (a compaction window that ends before the owner, as a split turn's history window does) or, with no owner before
	 * it, the first group whose owner the provider view still holds; a memory-recall notice tries the owner before it
	 * first. A group's notice for that text names it once per list.
	 */
	#nameNotices(tokens: readonly Token[]): void {
		const used = new Set<string>();
		let last: number | undefined;
		for (let start = 0; start < tokens.length; start++) {
			const token = tokens[start]!;
			if (token.notice === undefined) {
				const owned = this.#noticeGroups.findIndex(group => group.owner === token.id);
				if (owned >= 0) last = owned;
				continue;
			}
			for (const notice of tokens.slice(start)) {
				if (notice.notice === undefined) break;
				if (notice.id !== undefined) used.add(notice.id);
			}
			let end = start;
			while (end < tokens.length && tokens[end]!.notice !== undefined) end++;
			const next = tokens[end];
			const groupAt = (at: number) => (at >= 0 ? this.#noticeGroups[at] : undefined);
			const after = groupAt(next ? this.#noticeGroups.findIndex(group => group.owner === next.id) : -1);
			const before = groupAt(last ?? -1);
			const beyond = groupAt(last === undefined ? (this.#firstViewGroup() ?? -1) : last + 1);
			for (const notice of tokens.slice(start, end)) {
				if (notice.id !== undefined) continue;
				const text = notice.notice ?? "";
				const candidates = text === RECALL_NOTICE ? [before, after, beyond] : [after, before, beyond];
				notice.id = candidates.map(group => group?.notices.get(text)).find(id => id !== undefined && !used.has(id));
				if (notice.id !== undefined) used.add(notice.id);
			}
			start = end - 1;
		}
	}

	#firstViewGroup(): number | undefined {
		const view = new Set(messageMarkers(this.agent.state.messages));
		const at = this.#noticeGroups.findIndex(group => view.has(group.owner));
		return at >= 0 ? at : undefined;
	}

	/**
	 * Markers, notice texts and summary texts in a message's text, in text order: a serialized window can hold several
	 * of each, and a summary's text (which may repeat its own marker or quote others') stands for its one summary item.
	 */
	#textTokens(text: string): Token[] {
		const spans: { at: number; end: number; id: string }[] = [];
		for (const [summary, id] of this.#summaries)
			for (let at = text.indexOf(summary); at >= 0; at = text.indexOf(summary, at + summary.length))
				spans.push({ at, end: at + summary.length, id });
		const found: { at: number; token: Token }[] = spans.map(({ at, id }) => ({ at, token: { id } }));
		for (const match of text.matchAll(MARKER))
			if (!spans.some(span => match.index >= span.at && match.index < span.end))
				found.push({ at: match.index, token: { id: match[1] } });
		for (const notice of this.#noticeTexts)
			for (let at = text.indexOf(notice); at >= 0; at = text.indexOf(notice, at + notice.length))
				found.push({ at, token: { id: undefined, notice } });
		return found.sort((a, b) => a.at - b.at).map(({ token }) => token);
	}

	/**
	 * A prompt whose messages carry pending next-turn sources took them in its setup (the hidden turn,
	 * agent-session.ts:15383-15410, or a prompt's own take, 14013): `hidden-take` gives each a fresh claim identity, under
	 * which its marker is read from then on. An explicit prompt owns what it takes; any other prompt takes them as input
	 * of its own. `markers` are the prompt's raw content markers.
	 */
	#takeHidden(markers: readonly string[]): void {
		const taken = this.#hiddenPending.filter(id => markers.includes(id));
		if (taken.length === 0) return;
		this.#hiddenPending = this.#hiddenPending.filter(id => !taken.includes(id));
		const owner = markers.find(id => this.#explicit.has(id));
		const items = taken.map(source => {
			const id = `t${String(this.#nextClaim++).padStart(2, "0")}`;
			this.#aliases.set(source, id);
			return { source, id };
		});
		this.#apply({ type: "hidden-take", items, ...(owner ? { owner } : {}) });
	}

	get itemsEntered(): number {
		return this.#nextItem - 1;
	}

	/** The dispose move ran: the order ends at it, but for the refusal entries after it. */
	get disposed(): boolean {
		return this.#dispose !== undefined;
	}

	/** The dispose move is offered once the order entered an item, until it disposes. */
	get disposeEnabled(): boolean {
		return this.#nextItem > 1 && this.#dispose === undefined;
	}

	get refusalsFired(): number {
		return this.#refusals;
	}

	get armed(): ArmedSource | undefined {
		return this.#armed;
	}

	get stopHookArmed(): boolean {
		return this.#stopHookArmed;
	}

	/** `pass park` is armed for the next model-call pass. */
	get passParkArmed(): boolean {
		return this.#parkNext;
	}

	/** A model-call pass waits in the adapter's hook for `pass release`. */
	get passParked(): boolean {
		return this.#parkedPass !== undefined;
	}

	/** `produce recall` is armed for the next marked prompt. */
	get recallArmed(): boolean {
		return this.#recallArmed;
	}

	/** Whether reset move `kind` has a public target now. */
	resetEnabled(kind: ResetMove): boolean {
		if (this.#nextItem === 1) return false;
		switch (kind) {
			case "conversation":
				// `resetSessionContext` refuses while a response streams.
				return !this.runActive && !this.openCall && !this.#promptPending;
			case "new":
				// `newSession` throws while vibe mode is on ("Exit vibe mode first").
				return this.session.getVibeModeState()?.enabled !== true;
			case "switch": {
				const file = this.#leftFiles.at(-1);
				return file !== undefined && fs.existsSync(file);
			}
			case "branch":
			case "navigate":
			case "rewind-to":
				return this.#lastRequestEntry() !== undefined;
			case "navigate-reply":
			case "rewind-to-reply":
				return this.#replyBeforeLastRequest() !== undefined;
			case "navigate-back": {
				const leaf = this.#navigatedFrom;
				const sessionManager = this.session.sessionManager;
				return (
					leaf !== undefined &&
					sessionManager.getEntry(leaf) !== undefined &&
					!sessionManager.getBranch().some(entry => entry.id === leaf)
				);
			}
			default:
				return true;
		}
	}

	/** The last recorded user request on the current branch: `branch` and `navigateTree` land just before it. */
	#lastRequestEntry(): string | undefined {
		const entries = this.session.sessionManager.getBranch();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index]!;
			if (isTranscriptEntry(entry) && isUserRequestEntry(entry)) return entry.id;
		}
		return undefined;
	}

	/** The last saved assistant reply before the last recorded user request on the current branch (no hand-back). */
	#replyBeforeLastRequest(): string | undefined {
		const entries = this.session.sessionManager.getBranch();
		const request = entries.findLastIndex(entry => isTranscriptEntry(entry) && isUserRequestEntry(entry));
		return entries
			.slice(0, Math.max(request, 0))
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.id;
	}

	/** Reports the current session file's storage existence when it changed since the last report. */
	#reportSessionFile(): void {
		const file = this.session.sessionFile;
		if (!file) return;
		const exists = fs.existsSync(file);
		if (this.#fileReported.get(file) === exists) return;
		this.#fileReported.set(file, exists);
		this.#apply({ type: "session-file", id: this.#modelSession, file, exists });
	}

	/** Yield items still waiting in the session's yield queue, which new, switch, branch and navigation keep. */
	#pendingYields(): string[] {
		return [...this.#sources]
			.filter(([id, source]) => source === "yield" && this.session.yieldQueue.has(`oracle-${id}`))
			.map(([id]) => id);
	}

	/**
	 * One public session transition, reported as `transcript-reset` once the call returns; rewind's lands inside its
	 * queue-drain pause, so it is reported there, before the pause ends ({@link #rewindLanded}). A rewind-to is two
	 * transitions inside one whole rewind (`session.withRewind`): its rewind's reset where that lands, then its
	 * navigation's reset, from the history the rewind left, once `navigateTree` returns inside the rewind's move. New,
	 * switch and rewind abort through `session.abort()` even when idle, which the instance wrapper reports at that call
	 * ({@link #onAbortCall}); a failed switch is the rollback reset, reported at the session's reconnect
	 * ({@link #rollback}). A branch or navigation that hands its target prompt back to the editor names it (`target`,
	 * from the call's own return value). Only a returning switch and navigation back to another leaf load records: a
	 * record the transcript held before keeps its ID, a record a returning switch takes back from its parked session
	 * keeps its ID, and any other record is a reload with a fresh ID. A summarizing navigation and a /btw promotion
	 * publish their side operation's finished output (`derived`, then `transcript-reset.publish`); `btw` is the
	 * promotion's own call. The transition runs inside its driven call: a side operation's own (`call`), else one of the
	 * reset's kind, which ends after the transition's report.
	 */
	async #reset(
		kind: ResetMove | "btw",
		options: { summarize?: boolean; btw?: () => Promise<boolean>; call?: DrivenCall } = {},
	): Promise<void> {
		const call = options.call ?? this.#beginCall([], kind === "btw" ? "btw" : RESET_CALL_KINDS[kind]);
		try {
			await this.#drive(call, () => this.#transition(kind, options));
		} finally {
			if (!options.call) this.#endCall(call);
		}
	}

	async #transition(
		kind: ResetMove | "btw",
		options: { summarize?: boolean; btw?: () => Promise<boolean> },
	): Promise<void> {
		this.#rebuilds.length = 0;
		this.#targetEntry = undefined;
		let before = new Set(this.#branchMarkers());
		const run = this.#run && !this.#run.ended ? this.#run : undefined;
		const exchanges = kind === "new" || kind === "switch" || kind === "switch-fail";
		const leftSession = this.#modelSession;
		const leftFile = this.session.sessionFile;
		if (exchanges) this.#reportSessionFile();
		this.#cancels++;
		// A left session parks its records withheld and never carried (agent-session.ts:10118-10125).
		const held = [...before].filter(id => this.#withholdEmitted.has(id) && !this.#accepted.has(id));
		const switchTarget = kind === "switch" ? this.#leftFiles.pop() : undefined;
		let committed: boolean;
		let aborted: boolean | undefined;
		let handedBack: string | undefined;
		let reported = false;
		const navigation = kind === "rewind-to" ? "navigate" : kind === "rewind-to-reply" ? "navigate-reply" : undefined;
		const report = (): void => {
			reported = true;
			this.#reportReset(navigation ?? kind, options, {
				before,
				run,
				exchanges,
				leftSession,
				leftFile,
				held,
				handedBack,
			});
		};
		if (kind === "rewind") this.#rewindLanded = report;
		else if (navigation)
			this.#rewindLanded = () => {
				this.#reportReset("rewind", options, {
					before,
					run,
					exchanges,
					leftSession,
					leftFile,
					held,
					handedBack: undefined,
				});
				before = new Set(this.#branchMarkers());
			};
		else if (kind === "switch-fail") this.#rollback = () => this.#reportRollback();
		try {
			if (kind === "btw") committed = await (options.btw?.() ?? Promise.resolve(false));
			else
				({
					committed,
					target: handedBack,
					aborted,
				} = await this.#answeringInjectedTurns(
					this.#resetCall(
						kind,
						switchTarget,
						target => {
							handedBack = target;
							report();
						},
						options.summarize,
					),
				));
		} catch (error) {
			committed = false;
			if (kind !== "switch-fail") {
				this.#fail("HARNESS", `reset ${kind} threw: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		} finally {
			this.#rewindLanded = undefined;
		}
		if (kind === "switch-fail") {
			const rollback = this.#rollback;
			this.#rollback = undefined;
			if (committed) this.#fail("HARNESS", "switching to a malformed session file committed");
			else if (rollback) {
				// No reconnect means the switch failed before it disconnected: nothing was restored later than this.
				this.#note(
					"the failed switch reconnected no session listener: its rollback is reported as the call rejects",
				);
				rollback();
			}
			return;
		}
		if (!committed) {
			if (aborted) this.#summaryAborted();
			this.#note(`reset ${kind} did not commit`);
			return;
		}
		if (!reported) report();
	}

	/**
	 * A branch summary aborted after its op opened (navigateTree's aborted exits, agent-session.ts 21732-21734 and
	 * 21765-21767): each of its requests was reported where it started, and the op closes with the phase
	 * of what aborted it first, with no message since the product gives none. Any
	 * other summary that ends without a tree write is reported as before.
	 */
	#summaryAborted(): void {
		const op = this.#sideOp;
		if (op?.kind !== "branch-summary" || !op.opened || op.summaryAbort === undefined) return;
		this.#apply({
			type: "side-call",
			id: op.id,
			kind: "branch-summary",
			...(op.call ? { call: op.call.id } : {}),
			phase: op.summaryAbort,
		} as unknown as Event);
	}

	/** A failed switch's rollback reset: the branch the session restored ({@link #rollback}). */
	#reportRollback(): void {
		const branchEntries = this.#branchJournal();
		if (!branchEntries) return;
		const history = this.#branchMarkers();
		const recordHistory = this.#branchRecords();
		const event: Extract<Event, { type: "transcript-reset" }> = {
			type: "transcript-reset",
			kind: "switch",
			rollback: true,
			keep: [],
			history,
			...(recordHistory.length > history.length ? { recordHistory } : {}),
			branchEntries,
		};
		this.#apply(event);
	}

	/** The committed transition's `transcript-reset` and the bookkeeping it ends ({@link #reset}). */
	#reportReset(
		kind: ResetMove | "btw",
		options: { summarize?: boolean },
		call: {
			before: Set<string>;
			run: RunView | undefined;
			exchanges: boolean;
			leftSession: string;
			leftFile: string | undefined;
			held: string[];
			handedBack: string | undefined;
		},
	): void {
		const { before, run, exchanges, leftSession, leftFile, held, handedBack } = call;
		const sessionManager = this.session.sessionManager;
		const navigation = kind === "navigate" || kind === "navigate-reply" || kind === "navigate-back";
		// Every committed transition but tree navigation drops the session's pending next-turn input.
		if (!navigation) this.#hiddenPending = [];
		if (exchanges) {
			if (leftFile !== undefined) {
				if (held.length > 0 && this.#fileReported.get(leftFile)) this.#parked.set(leftSession, new Set(held));
				this.#leftFiles.push(leftFile);
				// What the left session saved (the reset reports only the new session's history).
				const left = this.#savedRecords(leftFile);
				this.#note(`left session ${leftFile} records [${left.join(",")}]`);
			}
			const productSession = sessionManager.getSessionId();
			this.#modelSession = this.#sessionIds.get(productSession) ?? productSession;
			this.#sessionIds.set(productSession, this.#modelSession);
		}
		const restored = kind === "switch" ? this.#parked.get(this.#modelSession) : undefined;
		this.#parked.delete(this.#modelSession);
		const branchEntries = this.#branchJournal();
		if (!branchEntries) return;
		// A rewind rebuilds nothing: its history is the branch, less what the last rebuild left out.
		const rebuilds = kind !== "rewind";
		const rebuild = rebuilds ? this.#rebuilds.at(-1) : undefined;
		this.#rebuilds.length = 0;
		const reset = rebuilds
			? this.#rebuiltHistory(kind === "switch" || kind === "navigate-back", before, restored, rebuild)
			: { history: this.#branchMarkers(), recordHistory: this.#branchRecords(), historyEntries: [], load: [] };
		if (!reset) return;
		const { history, recordHistory, historyEntries, load } = reset;
		const keep =
			kind === "conversation" || kind === "rewind"
				? []
				: [
						...this.#markers(this.agent.peekSteeringQueue()),
						...this.#markers(this.agent.peekFollowUpQueue()),
						...this.#pendingYields(),
					];
		const op = this.#sideOp;
		const publish =
			op?.opened && (options.summarize || kind === "btw")
				? { sideId: op.id, ids: kind === "btw" ? [op.entry, op.summary] : [op.summary] }
				: undefined;
		if (op && publish) {
			// Neither a branch summary nor an assistant answer has a display flag: the session shows both.
			this.#apply({
				type: "derived",
				id: op.summary,
				owner: op.entry,
				producer: op.id,
				kind: kind === "btw" ? "btw-answer" : "branch-summary",
				display: true,
				expiry: "record",
			});
		}
		// The rebuild's in-flight tool calls, as the installed build got them, and the entry a navigation or branch call
		// was given.
		const inFlightToolCallIds = rebuild?.inFlightToolCallIds;
		const targetEntry = navigation || kind === "branch" ? this.#targetEntry : undefined;
		this.#targetEntry = undefined;
		const sessionFile = this.session.sessionFile;
		const event: Extract<Event, { type: "transcript-reset" }> = {
			type: "transcript-reset",
			kind: (navigation ? "navigate-tree" : kind) as Extract<Event, { type: "transcript-reset" }>["kind"],
			keep,
			history,
			...(recordHistory.length > history.length ? { recordHistory } : {}),
			...(rebuilds ? { historyEntries } : {}),
			...(load.length > 0 ? { load } : {}),
			...(exchanges ? { sessionId: this.#modelSession, ...(sessionFile ? { sessionFile } : {}) } : {}),
			...(publish ? { publish, ...(op?.call ? { call: op.call.id } : {}) } : {}),
			...(handedBack !== undefined ? { target: handedBack } : {}),
			...(targetEntry !== undefined ? { targetEntry } : {}),
			...(inFlightToolCallIds ? { inFlightToolCallIds } : {}),
			branchEntries,
		};
		this.#apply(event);
		// A heard loop the transition closed before the session's own end handling settles here.
		this.#settleTurns();
		// A live branch or navigation keeps the run: its later records append to the replaced transcript.
		if (run && !run.ended && !run.aborted) {
			const length = this.agent.state.messages.length;
			run.transcriptAtClaim = length;
			run.transcriptSeen = length;
			if (run.transcriptAtRefusal !== undefined) run.transcriptAtRefusal = length;
			for (const id of before) if (!history.includes(id)) run.movedOff.add(id);
			run.moved = true;
		}
	}

	/**
	 * A rebuilding reset's history, read from the transcript the session rebuilt, at the report point: its items, its
	 * records with the reported replies and tool results in place,
	 * reloads under fresh IDs, and one journal entry per record ({@link #viewRows}). What the rebuild left out, a
	 * compaction's summarized records and the turns and customs it drops, is {@link #rebuildDropped}. The transition's
	 * last `buildSessionContext` call must be the build it installed: its context's messages give
	 * the same rows as this view, else the run fails as HARNESS.
	 */
	#rebuiltHistory(
		reloads: boolean,
		before: ReadonlySet<string>,
		restored: ReadonlySet<string> | undefined,
		rebuild: Rebuild | undefined,
	):
		| {
				history: string[];
				recordHistory: string[];
				historyEntries: string[];
				load: { id: string; from: string; entry: string }[];
		  }
		| undefined {
		const rows = this.#viewRows(this.agent.state.messages);
		if (!rows) return undefined;
		if (rebuild) {
			const built = this.#viewRows(rebuild.messages);
			if (!built) return undefined;
			const shown = (list: readonly ViewRow[]) =>
				list.map(row => `${row.entry}:${row.markers.join("+") || (row.output ?? "-")}`).join(",");
			if (shown(built) !== shown(rows)) {
				this.#fail(
					"HARNESS",
					`the transition's last rebuild [${shown(built)}] is not the view it installed [${shown(rows)}]`,
				);
				return undefined;
			}
		}
		const history: string[] = [];
		const recordHistory: string[] = [];
		const historyEntries: string[] = [];
		const load: { id: string; from: string; entry: string }[] = [];
		for (const { entry, markers, output } of rows) {
			if (output !== undefined) {
				recordHistory.push(output);
				historyEntries.push(entry);
			}
			for (const marker of markers) {
				const current = this.#aliases.get(marker) ?? marker;
				let id = current;
				if (reloads && !before.has(current) && !restored?.has(current)) {
					id = `l${String(this.#nextLoad++).padStart(2, "0")}`;
					load.push({ id, from: current, entry });
					this.#aliases.set(marker, id);
					this.#aliasLoads.set(marker, this.#nextLoad - 1);
				}
				history.push(id);
				recordHistory.push(id);
				historyEntries.push(entry);
			}
		}
		const rebuilt = new Set(recordHistory);
		const branchRecords = this.#recordPath(this.#entryMessages(this.#branchEntries()));
		this.#rebuildDropped.clear();
		for (const id of branchRecords) if (!rebuilt.has(id)) this.#rebuildDropped.add(id);
		return { history, recordHistory, historyEntries, load };
	}

	/**
	 * A rebuilt message list projected one row per message: the journal entry the rebuild tagged it with
	 * (`sessionEntryIdOf`), its item, or else the output record it stands for. The rebuild tags no summary message
	 * (session-context.ts tags only message and custom message entries): the compaction summary takes the compaction
	 * the rebuild used, the latest on the branch after its last reset boundary, and branch summaries take the branch's
	 * summary entries the rebuild emits, in order, matched by their text. Any other untagged message, a summary left
	 * unmatched or a message naming two records fails the run as HARNESS.
	 */
	#viewRows(view: readonly AgentMessage[]): ViewRow[] | undefined {
		const branch = this.session.sessionManager.getBranch();
		const boundary = branch.findLastIndex(entry => entry.type === "reset_boundary");
		const compactionAt = branch.findLastIndex(entry => entry.type === "compaction");
		const compaction = compactionAt > boundary ? branch[compactionAt] : undefined;
		const firstKept =
			compaction?.type === "compaction" ? branch.findIndex(entry => entry.id === compaction.firstKeptEntryId) : -1;
		const retainedFrom = !compaction
			? boundary + 1
			: firstKept >= 0 && firstKept < compactionAt
				? firstKept
				: compactionAt;
		const summaries = branch.filter(
			(entry, at): entry is Extract<SessionEntry, { type: "branch_summary" }> =>
				entry.type === "branch_summary" && at >= retainedFrom,
		);
		const entries: string[] = [];
		let summaryAt = 0;
		let compactionShown = false;
		for (const message of view) {
			const tag = sessionEntryIdOf(message);
			const summary = summaries[summaryAt];
			if (tag !== undefined) entries.push(tag);
			else if (message.role === "compactionSummary" && compaction && !compactionShown) {
				compactionShown = true;
				entries.push(compaction.id);
			} else if (message.role === "branchSummary" && summary && message.summary === summary.summary) {
				summaryAt++;
				entries.push(summary.id);
			} else {
				this.#fail(
					"HARNESS",
					`the rebuilt transcript holds an untagged ${message.role} message with no source entry`,
				);
				return undefined;
			}
		}
		if ((compaction !== undefined) !== compactionShown || summaryAt !== summaries.length) {
			this.#fail(
				"HARNESS",
				`the rebuilt transcript shows ${compactionShown ? 1 : 0} compaction and ${summaryAt} branch summaries, the branch ${compaction ? 1 : 0} and ${summaries.length}`,
			);
			return undefined;
		}
		const items = this.#itemsOf(view);
		const rows: ViewRow[] = [];
		for (const [at, message] of view.entries()) {
			const markers = items[at]!;
			const entry = entries[at]!;
			if (markers.length > 1) {
				this.#fail(
					"HARNESS",
					`rebuilt message of entry ${entry} names [${markers.join(",")}]: one journal entry each`,
				);
				return undefined;
			}
			rows.push({ entry, markers, output: markers.length === 0 ? this.#outputOf(message) : undefined });
		}
		return rows;
	}

	/**
	 * The session's selected branch as journal rows, root to leaf: `getBranch()` unsliced, each row read back through
	 * `getEntry`, with the binding its append reported. It must start at a root and end
	 * at the current leaf, or be empty with no leaf, else the run fails as HARNESS; so does an entry type the row table
	 * does not name, and a row no reported append bound and that names no record.
	 */
	#branchJournal(): AppendedEntry[] | undefined {
		const sessionManager = this.session.sessionManager;
		const branch = sessionManager.getBranch();
		const leaf = sessionManager.getLeafId();
		if (branch.length === 0 ? leaf !== null : branch[0]!.parentId !== null || branch.at(-1)!.id !== leaf) {
			this.#fail("HARNESS", `the selected branch does not run from a root to the leaf ${leaf}`);
			return undefined;
		}
		const rows: AppendedEntry[] = [];
		for (const { id } of branch) {
			const entry = sessionManager.getEntry(id);
			const row = entry && branchRow(entry);
			if (!entry || !row) {
				this.#fail("HARNESS", `branch entry ${id} of type ${entry?.type} has no journal row`);
				return undefined;
			}
			const binding = this.#entryBindings.has(id) ? this.#entryBindings.get(id) : this.#hydratedBinding(entry);
			if (binding === undefined) return undefined;
			rows.push({
				entry: id,
				parent: entry.parentId,
				row,
				binding: binding && typeof binding === "object" ? { ...binding } : binding,
			});
		}
		return rows;
	}

	/**
	 * The binding of a branch row whose append no event reported: the record it names (a marker, a reported output, a
	 * known summary), null for a row with none that is a reset boundary, bookkeeping or a background custom type.
	 */
	#hydratedBinding(entry: SessionEntry): Binding | undefined {
		const record =
			entry.type === "custom_message"
				? markersIn(entry.content).length === 1
					? markersIn(entry.content)[0]
					: undefined
				: entry.type === "compaction" || entry.type === "branch_summary"
					? this.#summaries.get(entry.summary)
					: entry.type === "message"
						? this.#recordOf(entry.message)
						: undefined;
		if (record !== undefined) return { kind: this.#isItem(record) ? "item" : "output", id: record };
		if (entry.type === "reset_boundary" || Object.hasOwn(BOOKKEEPING_ENTRY_TYPES, entry.type)) return null;
		const customType = entry.type === "custom" || entry.type === "custom_message" ? entry.customType : undefined;
		if (customType !== undefined && BACKGROUND_CUSTOM_TYPES.has(customType)) return null;
		this.#fail("HARNESS", `hydrated ${entry.type} entry ${entry.id} has no reported binding and names no record`);
		return undefined;
	}

	/** Every `session.abort` drops the session's pending session-stop continuations (agent-session.ts:8101-8106). */
	#dropHidden(): void {
		if (this.#hiddenPending.length === 0) return;
		this.#note(`abort drops pending next-turn sources [${this.#hiddenPending.join(",")}]`);
		this.#hiddenPending = [];
	}

	/**
	 * Whether side move `kind` has a public target now: compaction needs an idle session with a record to compact; an
	 * ephemeral turn may run beside a main run, but not while a prompt is in its setup; a branch summary and a /btw
	 * promotion need an idle session (their transitions refuse a streaming one) with a leaf to work from. While a
	 * background ephemeral turn is open no other side operation starts (the fake side provider serves one at a time);
	 * `release` needs its parked request.
	 */
	sideEnabled(kind: SideMove): boolean {
		if (kind === "release") return this.#heldOp?.parked !== undefined;
		if (this.#promptPending || this.#heldOp) return false;
		if (kind === "ephemeral" || kind === "ephemeral-hold") return true;
		const idle = !this.runActive && !this.openCall;
		if (kind === "branch-summary") return idle && this.#lastRequestEntry() !== undefined;
		if (kind === "btw") return idle && this.#nextItem > 1 && this.session.sessionManager.getLeafId() !== null;
		// Snapcompact declines a history its image archive would not shrink ("would not reduce context").
		if (kind === "snapcompact" && !this.#seeded) return false;
		return idle && this.#branchMarkers().length > 0;
	}

	/** The schedule entered its long prompt. */
	get seeded(): boolean {
		return this.#seeded;
	}

	/**
	 * One public side operation from outside. Its standalone side entry (`setupGuard: []`: no side call checks a prompt
	 * generation before it owns its operation) and `side-call` are reported at its first request to the fake side
	 * provider; a compaction reports them when its entry is appended (see {@link #compact}). An ephemeral turn and a
	 * /btw question are one request whose take ends the operation; their question carries the side entry's marker. An
	 * operation that publishes its own output saves it first, inside the same call: those saves are reported where they
	 * happen, tagged with the operation and the call, whose `driven-call-end` follows its return.
	 */
	async #sideCall(kind: SideMove): Promise<void> {
		if (kind === "release") {
			this.#release();
			return;
		}
		if (this.#dispose?.begun !== undefined) {
			this.#refuseCall(REFUSED_SIDES[kind]);
			return;
		}
		const n = String(this.#nextSide++).padStart(2, "0");
		const op: SideOp = {
			id: `op${n}`,
			entry: `o${n}`,
			summary: `s${n}`,
			kind,
			opened: false,
			requests: [],
			settled: [],
		};
		if (kind === "ephemeral-hold") {
			this.#holdEphemeral(op);
			return;
		}
		this.#sideOp = op;
		// A branch summary and a /btw promotion are driven calls of their kinds; a compaction writes no latch.
		if (kind !== "ephemeral")
			op.call = this.#beginCall([], kind === "branch-summary" || kind === "btw" ? kind : undefined);
		const call = op.call;
		try {
			// A navigation with nothing to summarize makes no side request and is reported as the plain navigate reset.
			if (kind === "branch-summary") await this.#reset("navigate", { summarize: true, call });
			else if (kind === "btw") await this.#drive(call!, () => this.#btw(op));
			else if (kind === "ephemeral") await this.#ephemeral(op);
			else await this.#drive(call!, () => this.#compact(op));
		} finally {
			this.#sideOp = undefined;
			if (op.call) this.#endCall(op.call);
		}
	}

	/**
	 * Starts an ephemeral turn with the probe tool and does not wait for it: its first request parks at the fake side
	 * provider (`SideOp.parked`) until `release`. The turn's readiness check before its second round (agent-session.ts
	 * 20422-20424) rejects with "Active session changed during ephemeral turn; retry." when the session
	 * generation moved since its call: a committed `newSession`/`switchSession` moves it, a rolled-back switch restores
	 * it. That ending is `side-call{phase:"session-changed"}`. Once dispose began (20196), the same check rejects with
	 * "Session is disposed.": `side-call{phase:"disposed", message}`, which cancels the operation
	 * without invalidating the session and saves nothing. A turn that goes on reports its second request and, once it
	 * settles, `side-call{phase:"finish"}`.
	 */
	#holdEphemeral(op: SideOp): void {
		this.#heldOp = op;
		op.running = this.session
			.runEphemeralTurn({
				promptText: `Side question ${marker(op.entry)}`,
				origin: "outside",
				readTools: { names: ["probe"], maxRounds: 1 },
			})
			.then(
				() => this.#heldEnded(op, undefined),
				(error: unknown) => this.#heldEnded(op, error),
			);
	}

	#heldEnded(op: SideOp, error: unknown): void {
		this.progress++;
		if (this.#heldOp === op) this.#heldOp = undefined;
		if (error === undefined) {
			this.#apply({ type: "side-call", id: op.id, kind: "ephemeral-turn", phase: "finish" });
			return;
		}
		const message = error instanceof Error ? error.message : String(error);
		if (op.opened && message === "Active session changed during ephemeral turn; retry.") {
			this.#apply({ type: "side-call", id: op.id, kind: "ephemeral-turn", phase: "session-changed" });
			return;
		}
		if (op.opened && message === SESSION_DISPOSED_ERROR && this.#dispose?.begun !== undefined) {
			this.#apply({
				type: "side-call",
				id: op.id,
				kind: "ephemeral-turn",
				phase: "disposed",
				message,
			} as unknown as Event);
			return;
		}
		this.#sideThrew(op, error);
	}

	/** Answers the background turn's parked first request with a probe tool call: the turn runs it, then checks. */
	#release(): void {
		const op = this.#heldOp;
		const parked = op?.parked;
		if (!op || !parked) {
			this.#fail("HARNESS", "release with no parked side request");
			return;
		}
		op.parked = undefined;
		const toolCall: ToolCall = { type: "toolCall", id: `probe-${parked.request}`, name: "probe", arguments: {} };
		const toolUse = reply([toolCall], "toolUse");
		parked.stream.push({ type: "start", partial: toolUse });
		this.#apply({ type: "take", request: parked.request, context: parked.context });
		parked.stream.push({ type: "toolcall_start", contentIndex: 0, partial: toolUse });
		parked.stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: toolUse });
		op.settled.push(parked.request);
		parked.stream.push({ type: "done", reason: "toolUse", message: toolUse });
	}

	#sideThrew(op: SideOp, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		if (op.memoryRefused && error === MEMORY_REFUSAL) this.#note(`side ${op.kind} ended by its memory refusal`);
		else if (op.opened) this.#fail("HARNESS", `side ${op.kind} threw: ${message}`);
		else this.#note(`side ${op.kind} made no request: ${message}`);
	}

	async #ephemeral(op: SideOp): Promise<void> {
		try {
			await this.session.runEphemeralTurn({
				promptText: `Side question ${marker(op.entry)}`,
				origin: "outside",
				tools: false,
			});
		} catch (error) {
			this.#sideThrew(op, error);
			return;
		}
		if (!op.opened) this.#fail("SEAM", "ephemeral turn returned without a side request");
	}

	/**
	 * A `/btw` question as the TUI asks it (`runBtwTurn`: an ephemeral turn with read tools, origin outside), then its
	 * promotion (`branchFromBtw`), which branches the session and records the question and its answer there: the btw
	 * reset that publishes them. The promotion names the leaf the turn left: the turn journals its usage as a
	 * `model_usage` entry that becomes the leaf (session-manager.ts `appendModelUsage`), and `branchFromBtw` refuses any
	 * other leaf (agent-session.ts:20539-20541).
	 */
	async #btw(op: SideOp): Promise<void> {
		const sessionManager = this.session.sessionManager;
		const question = `Side question ${marker(op.entry)}`;
		let answer: AssistantMessage;
		try {
			({ assistantMessage: answer } = await runBtwTurn(this.session, {
				question,
				conversationKey: `oracle-${op.id}`,
				onTextDelta: () => {},
				signal: new AbortController().signal,
			}));
		} catch (error) {
			this.#sideThrew(op, error);
			return;
		}
		if (!op.opened) {
			this.#fail("SEAM", "/btw turn returned without a side request");
			return;
		}
		const leafId = sessionManager.getLeafId();
		const sessionId = sessionManager.getSessionId();
		if (!leafId) return;
		this.#answers.add(op.summary);
		await this.#reset("btw", {
			btw: async () => {
				try {
					return !(await this.session.branchFromBtw(question, answer, leafId, sessionId)).cancelled;
				} catch (error) {
					// After dispose's onset the promotion is refused (agent-session.ts 21391): the operation ends as a
					// side turn the disposed check refused, and nothing is published.
					if (
						this.#dispose?.begun === undefined ||
						!(error instanceof Error) ||
						error.message !== SESSION_DISPOSED_ERROR
					)
						throw error;
					this.#apply({
						type: "side-call",
						id: op.id,
						kind: "ephemeral-turn",
						phase: "disposed",
						message: error.message,
					} as unknown as Event);
					return false;
				}
			},
			call: op.call,
		});
	}

	/**
	 * Manual compaction from outside (`session.compact`; the snapcompact or handoff mode for those moves). A foreground
	 * compaction first aborts through `#abortDisconnected({preserveCompaction: true})` (session-maintenance.ts), a full
	 * `session.abort()` even when idle, which the abort wrapper reports at that call. Its side requests wait for its
	 * entry ({@link #deferred}): the operation opens with the scope that entry names, its requests and the entry's own
	 * save follow there ({@link #onCompactionSaved}), and its publication (`compact-history`) where the session installs
	 * the view it rebuilt ({@link #publishCompaction}). The strategy follows the mode and
	 * the requests the product made: handoff is its own strategy (one request over the captured history); otherwise
	 * none (snapcompact's archive, or "No prior history.") is local and archives
	 * every summarized record, a turn-prefix request makes it split-turn, split at that request's first item, and
	 * anything else is text windows. `recordKept` is the view's record tail after the summary, from the entry's first
	 * kept record (an assistant reply too, when the kept-token budget ends there), and `recordSummarized` the exact
	 * prefix before it, replies and tool results included, less what an earlier compaction covered; both leave out the
	 * transient mode copies no entry holds, and both go out when either holds an output record.
	 */
	async #compact(op: SideOp): Promise<void> {
		op.startedDisposed = this.#dispose?.begun !== undefined;
		const buffered: Event[] = [];
		this.#deferred = buffered;
		let failure: unknown;
		try {
			await this.session.compact(undefined, {
				origin: "outside",
				...(op.kind === "snapcompact" ? { mode: "snapcompact" } : op.kind === "handoff" ? { mode: "handoff" } : {}),
			});
		} catch (error) {
			failure = error;
		} finally {
			this.#deferred = undefined;
		}
		const scope = op.scope;
		if (failure !== undefined || !scope) {
			if (op.memoryRefused && !scope) {
				// A compaction refused at its memory check writes no entry, so it never shows its scope: the operation
				// opens unscoped and the refusal ends it.
				this.#openUnscoped(op, false);
				this.#apply({
					type: "refusal",
					kind: "terminal",
					...(failure === MEMORY_REFUSAL ? { id: this.#newRefusalId() } : { accepted: false }),
					source: "memory",
					target: "side",
					sideId: op.id,
				});
			} else if (!scope && failure instanceof CompactionCancelledError && this.#dispose?.begun !== undefined) {
				// Dispose cancelled it before its entry: the operation opens unscoped,
				// its requests follow in their real order, and it closes as disposed.
				this.#openUnscoped(op, true);
				for (const event of buffered) this.#apply(event);
				this.#closeDisposed(op, failure);
				return;
			}
			if (failure !== undefined) this.#sideThrew(op, failure);
			else if (op.opened) this.#fail("SEAM", `side ${op.kind} made requests but appended no compaction entry`);
			else this.#note(`side ${op.kind} compacted nothing`);
			return;
		}
		if (!op.published) this.#fail("HARNESS", `compaction ${op.id} appended its entry but installed no view`);
	}

	/**
	 * A compaction reported at its end with no scope. A memory-refused one opens with its owner entry. One dispose
	 * cancelled opens without it, since after the onset the model admits no generic entry, and names its silent call
	 * and whether it started after the onset: with no compact-history or record-saved to follow, its open is where a
	 * usage row's call is checked.
	 */
	#openUnscoped(op: SideOp, cancelled: boolean): void {
		if (!cancelled)
			this.#apply({ type: "entry", id: op.entry, kind: "explicit", role: "side", source: "direct", setupGuard: [] });
		this.#apply({
			type: "side-call",
			id: op.id,
			kind: "compaction",
			...(cancelled ? {} : { owner: op.entry }),
			compactionOwner: "manual",
			compactionRoute: "direct",
			...(cancelled ? { ...(op.call ? { call: op.call.id } : {}), startedDisposed: op.startedDisposed } : {}),
		} as Event);
	}

	/** The close of a compaction dispose cancelled: the phase a disposed side turn ends with, the product's message. */
	#closeDisposed(op: SideOp, error: CompactionCancelledError): void {
		this.#apply({
			type: "side-call",
			id: op.id,
			kind: "compaction",
			phase: "disposed",
			message: error.message,
		} as unknown as Event);
	}

	/**
	 * The compaction's publication, at the session's `replaceMessagesFromSessionContext` right after its entry's append
	 * (session-maintenance.ts 3599-3624), before the reconnect lets a queued input claim: the view
	 * just installed must show exactly the tail the entry named.
	 */
	#publishCompaction(op: SideOp, scope: CompactionView): void {
		op.published = true;
		const after = this.#markers(this.agent.state.messages);
		const kept = after[0] === op.summary ? after.slice(1) : after;
		const recordAfter = this.#recordPath(this.agent.state.messages);
		const recordKept = recordAfter[0] === op.summary ? recordAfter.slice(1) : recordAfter;
		if (
			JSON.stringify(kept) !== JSON.stringify(scope.kept) ||
			JSON.stringify(recordKept) !== JSON.stringify(scope.recordKept)
		) {
			this.#fail(
				"SEAM",
				`compaction view it installed keeps [${recordKept.join(",")}], its entry named [${scope.recordKept.join(",")}]`,
			);
			return;
		}
		this.#apply({ type: "side-call", id: op.id, kind: "compaction", phase: "finish" });
		this.#apply({
			type: "compact-history",
			sideId: op.id,
			...(op.call ? { call: op.call.id } : {}),
			summary: op.summary,
			summarized: scope.summarized,
			...(scope.records
				? {
						recordSummarized: scope.recordSummarized,
						recordKept: scope.recordKept.filter(id => !this.#providerModes.has(id)),
					}
				: {}),
			kept: scope.kept,
			...(scope.strategy === "local" ? { archived: scope.summarized } : {}),
		});
	}

	/**
	 * The manual compaction's entry is appended (`appendCompaction`, before the session swaps in the view it rebuilds,
	 * session-maintenance.ts `#commitCompactionEntry`): the operation opens with the scope that entry names, then its
	 * side requests in order; the entry's own save follows. Kept is the provider view saved
	 * from the entry's first kept entry on, less what the rebuild drops: retry-recovered and aborted or errored turns
	 * with the results of their calls (session-context.ts `buildSessionContext`); it must be a tail of the view, and
	 * summarized is the rest.
	 */
	#onCompactionSaved(
		op: SideOp,
		entry: Extract<SessionEntry, { type: "compaction" }>,
		path: readonly SessionEntry[],
	): boolean {
		const deferred = this.#deferred ?? [];
		this.#deferred = undefined;
		op.opened = true;
		this.#summaries.set(entry.summary, op.summary);
		const messages = this.agent.state.messages;
		const firstKept = path.findIndex(saved => saved.id === entry.firstKeptEntryId);
		const retained = new Set(firstKept < 0 ? [] : path.slice(firstKept, -1).map(saved => saved.id));
		const droppedCalls = new Set<string>();
		const keep = messages.map(message => {
			const saved = sessionEntryIdOf(message);
			if (saved === undefined || !retained.has(saved)) return false;
			if (
				message.role === "assistant" &&
				(message.retryRecovery !== undefined || message.stopReason === "aborted" || message.stopReason === "error")
			) {
				for (const part of message.content) if (part.type === "toolCall") droppedCalls.add(part.id);
				return false;
			}
			return !(message.role === "toolResult" && droppedCalls.has(message.toolCallId));
		});
		const items = this.#itemsOf(messages).map(ids => ids.map(id => this.#aliases.get(id) ?? id));
		const records = this.#recordsOf(messages);
		const view = items.flat();
		const recordView = records.flat();
		const kept = items.filter((_, at) => keep[at]).flat();
		const recordKept = records.filter((_, at) => keep[at]).flat();
		const summarized = view.slice(0, view.length - kept.length);
		if (
			JSON.stringify(view.slice(summarized.length)) !== JSON.stringify(kept) ||
			JSON.stringify(recordView.slice(recordView.length - recordKept.length)) !== JSON.stringify(recordKept)
		) {
			this.#fail(
				"SEAM",
				`compaction kept records [${recordKept.join(",")}] are no tail of [${recordView.join(",")}]`,
			);
			return false;
		}
		const recordSummarized = recordView
			.slice(0, recordView.length - recordKept.length)
			.filter(id => !this.#covered.has(id) && !this.#providerModes.has(id));
		for (const id of recordSummarized) this.#covered.add(id);
		const prefix = op.requests.find(request => request.role === "turn-prefix");
		const strategy: CompactionStrategy =
			op.kind === "handoff"
				? "handoff"
				: op.requests.length === 0
					? "local"
					: prefix
						? "split-turn"
						: "text-windows";
		const splitAt = prefix ? summarized.indexOf(prefix.context[0] ?? "") : undefined;
		if (splitAt !== undefined && splitAt < 0) {
			this.#fail("SEAM", `turn-prefix request ${prefix?.id} carries no summarized item`);
			return false;
		}
		op.scope = {
			summarized,
			kept,
			recordSummarized,
			recordKept,
			records: [...recordSummarized, ...recordKept.filter(id => !this.#providerModes.has(id))].some(id =>
				this.#outputIds.has(id),
			),
			strategy,
		};
		this.#note(`compaction ${op.id}: ${strategy}, requests ${op.requests.map(r => `${r.id}:${r.role}`).join(" ")}`);
		this.#apply({ type: "entry", id: op.entry, kind: "explicit", role: "side", source: "direct", setupGuard: [] });
		this.#apply({
			type: "side-call",
			id: op.id,
			kind: "compaction",
			owner: op.entry,
			compactionOwner: "manual",
			compactionRoute: "direct",
			compaction: { strategy, summarized, kept, ...(splitAt !== undefined ? { splitAt } : {}) },
			startedDisposed: op.startedDisposed,
		});
		for (const event of deferred) this.#apply(event);
		return this.failure === undefined;
	}

	/**
	 * One reset call, and the record its branch or navigation handed back to the editor: `branch` hands its target
	 * request back whenever it commits (it throws for any other entry, agent-session.ts 20693-20712), `navigateTree` when
	 * it commits with an `editorText`, also an empty one (an image-only prompt). Every navigation's target is the entry
	 * the person picks before the call. A rewind-to is the interactive rewind (selector-controller.ts `#rewindTo`):
	 * `session.withRewind(true, move)` aborts, then runs the move, a navigation with `requireIdle`, which refuses a
	 * session a turn took meanwhile and leaves the tree as it was. Its navigation's reset goes out inside the move
	 * (`moved`), since the rewind holds queue drains until the move returns.
	 */
	async #resetCall(
		kind: ResetMove,
		switchTarget: string | undefined,
		moved: (target: string | undefined) => void,
		summarize = false,
	): Promise<{ committed: boolean; target?: string; aborted?: boolean }> {
		const session = this.session;
		switch (kind) {
			case "conversation":
				return { committed: (await session.resetSessionContext()) !== undefined };
			case "rewind":
				await session.abortForRewind();
				return { committed: true };
			case "new":
				return { committed: await session.newSession() };
			case "switch":
				// The mock model the left session recorded is not in the test registry: restoring it would fail the
				// switch and roll it back.
				return {
					committed:
						switchTarget !== undefined && (await session.switchSession(switchTarget, { keepModel: true })),
				};
			case "switch-fail":
				return { committed: await session.switchSession(this.#malformedFile) };
			case "branch": {
				const entry = this.#lastRequestEntry() ?? "";
				const target = this.#entryRecord(entry);
				this.#targetEntry = entry;
				const committed = !(await session.branch(entry)).cancelled;
				return committed && target !== undefined ? { committed, target } : { committed };
			}
			case "rewind-to":
			case "rewind-to-reply": {
				const entry = (kind === "rewind-to" ? this.#lastRequestEntry() : this.#replyBeforeLastRequest()) ?? "";
				const target = this.#entryRecord(entry);
				try {
					const result = await session.withRewind(true, async () => {
						if (this.#rewindLanded) this.#fail("HARNESS", "the rewind's abort ended with no queue-drain pause");
						this.#navigatedFrom = session.sessionManager.getLeafId() ?? undefined;
						this.#targetEntry = entry;
						const navigated = await session.navigateTree(entry, { requireIdle: true, origin: "outside" });
						if (!navigated.cancelled) moved(navigated.editorText !== undefined ? target : undefined);
						return navigated;
					});
					return { committed: !result.cancelled };
				} catch (error) {
					if (!(error instanceof SessionBusyError)) throw error;
					this.#note(`${kind} navigation refused: ${error.message}`);
					return { committed: false };
				}
			}
			case "navigate":
			case "navigate-reply":
			case "navigate-back": {
				const entry =
					(kind === "navigate"
						? this.#lastRequestEntry()
						: kind === "navigate-back"
							? this.#navigatedFrom
							: this.#replyBeforeLastRequest()) ?? "";
				const target = this.#entryRecord(entry);
				if (kind !== "navigate-back") this.#navigatedFrom = session.sessionManager.getLeafId() ?? undefined;
				this.#targetEntry = entry;
				const result: NavigateTreeResult = await session.navigateTree(
					entry,
					kind === "navigate" && summarize ? { summarize, origin: "outside" } : {},
				);
				const committed = !result.cancelled;
				return committed && result.editorText !== undefined && target !== undefined
					? { committed, target }
					: { committed, ...(result.aborted ? { aborted: true } : {}) };
			}
		}
	}

	/**
	 * The stable record a persisted entry stands for: its one item as its content names it (a reload keeps the record ID
	 * of the item it reloads), or its reported output record.
	 */
	#entryRecord(entryId: string): string | undefined {
		const entry = this.session.sessionManager.getEntry(entryId);
		const [message] = entry ? this.#entryMessages([entry]) : [];
		if (!message) return undefined;
		const ids = this.#rawMarkers([message]);
		return ids.length === 1 ? ids[0] : ids.length === 0 ? this.#outputOf(message) : undefined;
	}

	/** A session-stop continuation waits in the session's next-turn queue (no prompt took it). */
	get stopContinuationPending(): boolean {
		return this.#hiddenPending.length > 0;
	}

	/**
	 * The path a text entry took at its first public observation must be the one its reported setup guard assumed: the
	 * session chooses between prompting, queueing and holding for an explicit request after the entry's stamp.
	 */
	#checkPath(id: string, observed: EntryPath): void {
		const reported = this.#paths.get(id);
		if (reported === undefined) return;
		this.#paths.delete(id);
		if (reported !== observed && !(reported === "kept" && observed === "queued")) {
			this.#fail("SEAM", `entry ${id} reported on the ${reported} path took the ${observed} path`);
		}
	}

	/** Whether a provider call waits for an answer. */
	get openCall(): boolean {
		return this.#calls.some(call => !call.ended);
	}

	get runActive(): boolean {
		return this.#run !== undefined && !this.#run.ended;
	}

	/** Whether the transcript ends with a refused or failed reply, which a retry or resume may continue. */
	get continuableTail(): boolean {
		const last = this.agent.state.messages.at(-1);
		return last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted");
	}

	// ---- observation seams -------------------------------------------------------------------------------------

	#installSeams(): void {
		const agent = this.agent;
		const prompt = agent.prompt.bind(agent) as (
			input: string | AgentMessage | AgentMessage[],
			imagesOrOptions?: ImageContent[] | AgentPromptOptions,
			options?: AgentPromptOptions,
		) => Promise<void>;
		vi.spyOn(agent, "prompt").mockImplementation(((
			input: string | AgentMessage | AgentMessage[],
			imagesOrOptions?: ImageContent[] | AgentPromptOptions,
			options?: AgentPromptOptions,
		) => {
			const messages = typeof input === "string" ? [] : Array.isArray(input) ? input : [input];
			const busy = agent.state.isStreaming;
			if (!busy) {
				this.#resolveResume(messages);
				this.#resolveAutoContinue(messages);
				this.#takeHidden(this.#rawMarkers(messages));
				this.#deriveNotices(messages);
				const ids = this.#markers(messages);
				for (const id of ids) this.#checkPath(id, "direct");
				this.#onRunStart(ids, true);
			} else this.#note(`agent.prompt while streaming: ${this.#markers(messages).join(",")}`);
			const view = busy ? undefined : this.#run;
			const run = prompt(input, imagesOrOptions, options);
			return view ? this.#settleRun(run, view) : run;
		}) as Agent["prompt"]);
		const resume = agent.continue.bind(agent);
		vi.spyOn(agent, "continue").mockImplementation((signal?: AbortSignal, options?: AgentContinueOptions) => {
			const busy = agent.state.isStreaming;
			if (!busy) {
				this.#resolveResume(undefined);
				this.#onRunStart([], false, signal);
			} else this.#note("agent.continue while streaming");
			const view = busy ? undefined : this.#run;
			const run = resume(signal, options);
			return view ? this.#settleRun(run, view) : run;
		});
		// The main loop's stream: a call-through on the module namespace marks the calls whose stream
		// function is the Agent's own, and the first non-assistant stream pushing inside that synchronous call must be
		// the stream it returns.
		const startLoop = agentLoop.agentLoop;
		vi.spyOn(agentLoop, "agentLoop").mockImplementation((prompts, context, config, signal, streamFn) =>
			streamFn === agent.streamFn
				? this.#openLoop(config, () => startLoop(prompts, context, config, signal, streamFn))
				: startLoop(prompts, context, config, signal, streamFn),
		);
		const continueLoop = agentLoop.agentLoopContinue;
		vi.spyOn(agentLoop, "agentLoopContinue").mockImplementation((context, config, signal, streamFn) =>
			streamFn === agent.streamFn
				? this.#openLoop(config, () => continueLoop(context, config, signal, streamFn))
				: continueLoop(context, config, signal, streamFn),
		);
		const push = EventStream.prototype.push;
		const conformance = this;
		vi.spyOn(EventStream.prototype, "push").mockImplementation(function (this: EventStream<unknown>, event: unknown) {
			conformance.#onPush(this, event);
			return push.call(this, event);
		});
		for (const lane of ["steer", "followUp"] as const) {
			const queue = agent[lane].bind(agent);
			vi.spyOn(agent, lane).mockImplementation((message: AgentMessage) => {
				queue(message);
				for (const id of messageMarkers([message])) this.#onEnqueue(id, lane);
			});
		}
		agent.onQueueChange(() => {
			// The Agent's full clear inside `beginDispose` (agent-session.ts 10044) is the onset's own, which
			// `dispose-begun` stands for.
			if (this.#beginningDispose) return;
			this.#observeWithheld();
			this.#onDelivery();
		});
		const prepare = agent.prepareQueuedMessages;
		agent.prepareQueuedMessages = async (messages, signal, queue, onRefusal) => {
			const lane = queue === "steering" ? "steer" : "followUp";
			const batch = messageMarkers(messages);
			// Input a refusal withheld reaches a preparation only once an explicit request released it: it is that
			// request's carry, which the model-call-start reports, not a prepared original.
			const ids = batch.filter(id => !this.#withheld.has(id));
			this.#note(`prepareQueuedMessages ${lane} [${batch.join(",")}] originals [${ids.join(",")}]`);
			if (ids.length === 0) return prepare?.(messages, signal, queue, onRefusal);
			if (this.#liveTaking) {
				// A live frame's dequeue (`LOOP_LIVE_TAKE`, agent.ts:3174) takes steering for the in-flight response: no
				// queued delivery follows it, so it is the model's `prepare-live`, not a claimed preparation.
				this.#liveTaken = ids;
				this.#apply({ type: "prepare-live", ids, mode: this.agent.getSteeringMode() });
				return prepare?.(messages, signal, queue, onRefusal);
			}
			const claim = this.#onPrepareClaim(lane);
			if (this.#armed === "queued-preparation") {
				this.#armed = undefined;
				this.#refuse("queued-preparation", () => onRefusal?.(PREPARATION_REFUSAL), claim);
			}
			const preparation = await prepare?.(messages, signal, queue, onRefusal);
			if (!preparation) {
				// An undefined preparation delivers the batch unchanged: the Agent commits it as it returns.
				this.#onPrepareCommit(claim, lane, ids);
				return undefined;
			}
			return {
				commit: () => {
					const additional = preparation.commit();
					if (additional === undefined) return additional;
					// A queued task's agent start builds the same companions a direct prompt's does (memory recall, mode
					// context, ...: agent-session.ts `#prepareQueuedUserTask` → `#prepareAgentStart`), delivered with the
					// batch: derived input of its first item.
					this.#deriveNotices([...messages, ...additional]);
					this.#onPrepareCommit(claim, lane, ids);
					return additional;
				},
			};
		};
		const prepareHandler = agent.prepareQueuedMessages;
		const inputSent = agent.onInputSent;
		const sentHandler = (messages: readonly AgentMessage[]) => {
			const frame = this.#liveFrame;
			let request: string | undefined;
			if (frame) {
				// A live frame's acceptance reports its messages here too (agent.ts:3181-3187, 2302-2318). The run records
				// them after the response and its next request carries them as input (an unrecorded live delivery). They
				// were delivered, so a later refusal of that request does not touch them (agent.ts `#recordRunLiveSteering`).
				for (const id of this.#markers(messages)) this.#liveDelivered.add(id);
				this.#apply({ type: "live-accept", request: frame.request, context: frame.context });
				request = frame.request;
			} else request = this.#onInputSent(this.#markers(messages));
			// The session's handler queues a moved record's save on the persistence tail; the save runs under this store.
			if (request === undefined) inputSent?.(messages);
			else acceptScope.run(request, () => inputSent?.(messages));
		};
		agent.onInputSent = sentHandler;
		// The loop's own events reach this subscriber in the Agent's synchronous emit, connected or not: the input a
		// settlement emits is read with the frames that emit it. The loop's `agent_end` is the run's settlement, which the
		// session never forwards (agent-session.ts 7066).
		agent.subscribe(event => {
			if (event.type === "agent_end") {
				if (this.#connected) {
					// The session settles the turn at its own `agent_end` handling (agent-session.ts 7505-7521): the last
					// assistant message decides, and none assigns nothing.
					const last = event.messages.findLast(message => message.role === "assistant");
					this.#settlements.push(last !== undefined && !isUserInterruptAbort(last));
				}
				this.#onLoopEnd();
			} else if (event.type === "message_end") this.#onInputEmitted(event.message);
			else if (event.type === "message_start" && event.message.role !== "assistant" && this.emissionOrder.length < 3)
				this.emissionOrder.push("subscriber");
		});
		const session = this.session;
		// Before the session disposes, its own input handler and preparation go back on the Agent, so its identity checks
		// detach them at the onset (agent-session.ts 10057-10061): the adapter keeps no handler there after the
		// product's detach.
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(() => {
			if (agent.onInputSent === sentHandler) agent.onInputSent = inputSent;
			if (agent.prepareQueuedMessages === prepareHandler) agent.prepareQueuedMessages = prepare;
			return dispose();
		});
		// The dispose move's onset: `dispose-begun` right after the real `beginDispose` returns, which `#doDispose` calls
		// first (agent-session.ts 10266-10267), a dispose deferred by a project move's input included. Test cleanup's own
		// dispose reports nothing.
		const beginDispose = session.beginDispose.bind(session);
		vi.spyOn(session, "beginDispose").mockImplementation(() => {
			const state = this.#dispose;
			const onset = state !== undefined && state.begun === undefined;
			this.#beginningDispose = onset;
			try {
				beginDispose();
			} finally {
				this.#beginningDispose = false;
			}
			if (onset) this.#onDisposeBegun();
		});
		// Own-property wrappers on the session instance: its own callers (new, switch, rewind, compaction) reach these
		// methods through `this`.
		const abort = session.abort.bind(session);
		vi.spyOn(session, "abort").mockImplementation(options => {
			this.#onAbortCall(options);
			const done = abort(options);
			this.#afterAbortCall(options);
			done.then(
				() => this.#apply({ type: "abort-completed" }),
				(error: unknown) =>
					this.#note(`session.abort rejected: ${error instanceof Error ? error.message : String(error)}`),
			);
			return done;
		});
		// A whole rewind: `rewind-start` at the call, `rewind-end` in its finally. Its queue-drain
		// pause keeps the seams below, nested inside.
		const withRewind = session.withRewind.bind(session);
		vi.spyOn(session, "withRewind").mockImplementation(
			async <T>(abortFirst: boolean, move: () => Promise<T>): Promise<T> => {
				this.#apply({ type: "rewind-start" });
				try {
					return await withRewind(abortFirst, move);
				} finally {
					this.#apply({ type: "rewind-end" });
				}
			},
		);
		const abortForRewind = session.abortForRewind.bind(session);
		vi.spyOn(session, "abortForRewind").mockImplementation(() => {
			// Its own queue-drain pause opens in this synchronous step; the rewind lands at that pause's teardown end,
			// inside a whole rewind's outer pause too.
			this.#rewindPauseNext = true;
			// The `rewind-abort` call is the bare `abortForRewind` (agent-session.ts 17786), never one inside a rewind.
			if (
				callScope.getStore()?.kind === "rewind-abort" &&
				productFrames().some(frame => frame.name === "withRewind")
			)
				this.#fail("HARNESS", `a rewind-abort call reached abortForRewind inside withRewind`);
			return abortForRewind();
		});
		// A compaction publishes where the session installs the view it rebuilt, right after the entry's append and before
		// its reconnect lets anything claim (session-maintenance.ts 3599-3624).
		const replaceMessagesFromSessionContext = session.replaceMessagesFromSessionContext.bind(session);
		vi.spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(messages => {
			replaceMessagesFromSessionContext(messages);
			const op = this.#sideOp;
			if (op?.scope && !op.published) this.#publishCompaction(op, op.scope);
		});
		// A restoration's commit and a chain repair are each one `agent.replaceMessages` call, told apart by its immediate
		// product caller: the records of the transcript before and after
		// it give what the splice put back or moved ({@link restoredIds}). Each schedules the deferred redraw.
		const replaceMessages = agent.replaceMessages.bind(agent);
		vi.spyOn(agent, "replaceMessages").mockImplementation(messages => {
			const caller = productFrames()[0]?.name;
			const scheduler = caller === RESTORATION || caller === CHAIN_REPAIR;
			const before = scheduler ? this.#recordPath(agent.state.messages) : [];
			replaceMessages(messages);
			if (caller === RESTORATION) this.#onAcceptanceRestored(before, this.#recordPath(messages));
			else if (caller === CHAIN_REPAIR) this.#onChainRepaired(before, this.#recordPath(messages));
		});
		const withQueueDrainPaused = session.withQueueDrainPaused.bind(session);
		vi.spyOn(session, "withQueueDrainPaused").mockImplementation(async teardown => {
			const rewind = this.#rewindPauseNext;
			this.#rewindPauseNext = false;
			try {
				await withQueueDrainPaused(async () => {
					// The teardown's first statement runs in the synchronous step of the product's depth increment.
					if (this.#drainPauses++ === 0) this.#apply({ type: "wake-gate", gate: "drainPaused", value: true });
					try {
						await teardown();
					} finally {
						if (rewind) {
							const landed = this.#rewindLanded;
							this.#rewindLanded = undefined;
							landed?.();
						}
						// The product's depth returns to 0 in its own finally, one microtask later.
						if (--this.#drainPauses === 0) this.#drainFallPending = true;
					}
				});
			} finally {
				// A product without the pause's depth-zero `requestIdleFlush` shows no seam at the fall,
				// which lies before the call resolves: it is reported here, at the end of that bracket.
				this.#drainFall();
			}
		});
		const requestIdleFlush = session.yieldQueue.requestIdleFlush.bind(session.yieldQueue);
		vi.spyOn(session.yieldQueue, "requestIdleFlush").mockImplementation((...args) => {
			// The pause's depth-zero branch calls it first, ahead of the drain and IRC resume it
			// schedules: while a pause's teardown has settled, this call is the exact fall.
			this.#drainFall();
			return requestIdleFlush(...args);
		});
		const sessionManager = session.sessionManager;
		const appended = sessionManager.onEntryAppended;
		sessionManager.onEntryAppended = entry => {
			// The notification runs inside `#recordEntry` right after the index took the entry (session-manager.ts
			// 2821-2841): the leaf read first is the one that append left, a side usage's restored leaf included (737-745).
			const leaf = sessionManager.getLeafId();
			appended?.(entry);
			this.#onEntryAppended(entry, leaf);
		};
		// The writer seal: `dispose-sealed` right after the first real `seal()` of the dispose move (agent-session.ts 10413);
		// the final release calls it again.
		const seal = sessionManager.seal.bind(sessionManager);
		vi.spyOn(sessionManager, "seal").mockImplementation(() => {
			seal();
			const state = this.#dispose;
			if (state?.begun !== undefined && state.sealed === undefined) this.#onDisposeSealed();
		});
		// A transition's rebuild (its `inFlightToolCallIds` option): each `buildSessionContext` call with a reset site on
		// its stack records the option exactly as passed, absent staying absent, and the context it returned; every call
		// is noted in order.
		const buildSessionContext = sessionManager.buildSessionContext.bind(sessionManager);
		vi.spyOn(sessionManager, "buildSessionContext").mockImplementation(options => {
			const context = buildSessionContext(options);
			const site = productFrames().find(frame => RESET_SITES.some(row => row.caller === frame.name));
			if (site) {
				const inFlightToolCallIds = options?.inFlightToolCallIds ? [...options.inFlightToolCallIds] : undefined;
				this.#rebuilds.push({ inFlightToolCallIds, messages: context.messages });
				this.#note(
					`rebuild ${this.#rebuilds.length} under ${site.name}: inFlightToolCallIds ${inFlightToolCallIds ? `[${inFlightToolCallIds.join(",")}]` : "absent"}, ${context.messages.length} messages`,
				);
			}
			return context;
		});
		agent.addBeforeModelCallHook((signal, _context, onRefusal) => this.#beforeModelCall(signal, onRefusal));
		// The Agent's one caller of these hooks always passes a refusal callback (agent.ts 1444).
		agent.addBeforeQueuedMessageDequeueHook((_signal, onRefusal) => this.#beforeDequeue(onRefusal!));
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async (signal, _confirmer, onDenial) => {
				const usageHold = this.#usageHold;
				if (usageHold) {
					this.#usageHold = undefined;
					usageHold.reached.resolve();
					// It replaces the real check, which ends with false once its signal aborts (turn-recovery.ts 2584, 2592).
					const aborted = Promise.withResolvers<boolean>();
					if (signal.aborted) aborted.resolve(false);
					else signal.addEventListener("abort", () => aborted.resolve(false), { once: true });
					const committed = await Promise.race([usageHold.gate.promise.then(() => true), aborted.promise]);
					this.#note(committed ? "held usage check released" : "held usage check ended by its signal");
					return committed;
				}
				if (this.#armed !== "usage-preflight") return false;
				if (!agent.state.isStreaming) {
					// A prompt's setup check: a session refusal (target none) whose acceptance shows as the drop.
					if (!this.#promptPending) return false;
					this.#armed = undefined;
					this.#setupRefusal = "usage-preflight";
					this.#note("usage check denies a prompt's setup");
					onDenial?.(DENIAL);
					throw DENIAL;
				}
				this.#armed = undefined;
				this.#ensureClaimed();
				this.#refuse("usage-preflight", () => onDenial?.(DENIAL));
				throw DENIAL;
			},
		);
		// The post-compaction continuation: scheduled where the session first reads the
		// Agent's deliverable queue (agent-session.ts 8405), built where its eager nudges are built (8427, the only
		// caller), entered at the session's prompt with it.
		const hasDeliverable = agent.hasDeliverableQueuedMessages.bind(agent);
		vi.spyOn(agent, "hasDeliverableQueuedMessages").mockImplementation(() => {
			const deliverable = hasDeliverable();
			this.#onDeliverableCheck(deliverable);
			return deliverable;
		});
		const buildNudges = TodoTracker.prototype.buildPostCompactionEagerNudges;
		vi.spyOn(TodoTracker.prototype, "buildPostCompactionEagerNudges").mockImplementation(function (
			this: TodoTracker,
		) {
			const nudges = buildNudges.call(this);
			conformance.#onAutoContinueBuilt(nudges);
			return nudges;
		});
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation((delay, options) => {
			const signal = options?.signal;
			// The real wait rejects at once for an aborted signal, and when it aborts during the wait, with an AbortError
			// whose cause is the reason; the product's waits catch it (agent-session.ts 8078,
			// session-maintenance.ts 8014, utils async.ts 27, 41). So an aborted signal takes the real wait, held or not.
			if (signal?.aborted) return wait(delay, options);
			const hold = this.#scheduledWaitHold;
			if (!hold) return Promise.resolve();
			this.#scheduledWaitHold = undefined;
			hold.delay = delay ?? 0;
			this.progress++;
			const held = Promise.withResolvers<void>();
			const onAbort = () => held.resolve(wait(0, { signal }));
			void hold.gate.promise.then(() => {
				signal?.removeEventListener("abort", onAbort);
				held.resolve();
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			return held.promise;
		});
		const prepareMemoryRequest = SessionMemory.prototype.prepareMemoryRequest;
		vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementation(function (
			this: SessionMemory,
			...args: Parameters<SessionMemory["prepareMemoryRequest"]>
		) {
			// An aborted signal takes the real call, which rejects before any refusal (session-memory.ts 206 through
			// abortable.ts 75-77, then 247), and leaves the arm for the next caller.
			if (args[0]?.aborted || conformance.#armed !== "memory" || !conformance.#memoryRefusal(args[2]))
				return prepareMemoryRequest.apply(this, args);
			return Promise.reject(MEMORY_REFUSAL);
		});
		const buildSystemPrompt = SessionTools.prototype.buildSystemPromptForAgentStart;
		vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockImplementation(function (
			this: SessionTools,
			...args: Parameters<SessionTools["buildSystemPromptForAgentStart"]>
		) {
			const prepared = buildSystemPrompt.apply(this, args);
			if (!conformance.#recallArmed || !markersIn(args[0]).length) return prepared;
			conformance.#recallArmed = false;
			return prepared.then(preparation => ({
				...preparation,
				memoryNotice: { content: RECALL_NOTICE, details: undefined },
			}));
		});
	}

	/**
	 * A named-replay producer: vibe or plan mode on or off, a memory-recall notice for the next marked prompt's
	 * preparation, or one unfinished todo. Leaving a mode drops its context from the live history, the Agent queues and
	 * the pending next-turn messages (`#dropModeContext`): the model's `mode-drop` for that custom type, reported at the
	 * call.
	 */
	#produce(producer: Producer): void {
		const session = this.session;
		if (producer === "vibe") session.setVibeModeState({ enabled: true });
		else if (producer === "plan")
			session.setPlanModeState({ enabled: true, planFilePath: harnessDir().join(`plan-${Bun.randomUUIDv7()}.md`) });
		else if (producer === "vibe-exit" || producer === "plan-exit") {
			const vibe = producer === "vibe-exit";
			this.#apply({
				type: "queue-operation",
				call: {
					type: "mode-drop",
					customType: vibe ? VIBE_MODE_CONTEXT_MESSAGE_TYPE : PLAN_MODE_CONTEXT_MESSAGE_TYPE,
				},
			});
			if (vibe) session.setVibeModeState({ enabled: false });
			else session.setPlanModeState(undefined);
		} else if (producer === "todo")
			session.setTodoPhases([{ name: "Oracle", tasks: [{ content: "Oracle task", status: "pending" }] }]);
		else this.#recallArmed = true;
	}

	/**
	 * Armed `memory`: the next memory preparation of a mapped caller refuses the way the product's own suite forces it
	 * (agent-session-refusal-hold.test.ts:368-378): its refusal callback, then the throw. The run's first model-call
	 * hook passes the run's record (target run, acceptance from the Agent's refusal count); manual compaction and
	 * handoff pass their own record and the ephemeral turn none, and each refuses only its side operation. Returns false
	 * for a caller the mapping does not name, which leaves the arm for the next one.
	 */
	#memoryRefusal(onRefusal: ((error: unknown) => void) | undefined): boolean {
		const side = this.#sideOp ?? this.#heldOp;
		const compaction = ["compact", "snapcompact", "handoff"].includes(this.#sideOp?.kind ?? "");
		if (onRefusal === undefined) {
			// Only the ephemeral turn prepares memory without a refusal record (agent-session.ts:19432).
			if (!side || compaction || side.kind === "branch-summary") return false;
			this.#armed = undefined;
			this.#refusals++;
			side.memoryRefused = true;
			this.#openSide(side);
			this.#apply({
				type: "refusal",
				kind: "terminal",
				id: this.#newRefusalId(),
				source: "memory",
				target: "side",
				sideId: side.id,
			});
			return true;
		}
		if (this.#sideOp && compaction) {
			this.#armed = undefined;
			this.#refusals++;
			this.#sideOp.memoryRefused = true;
			onRefusal(MEMORY_REFUSAL);
			return true;
		}
		if (!this.runActive) return false;
		this.#armed = undefined;
		this.#ensureClaimed();
		this.#refuse("memory", () => onRefusal(MEMORY_REFUSAL), undefined, false, "run");
		return true;
	}

	/**
	 * A non-compaction side operation's standalone side entry (`setupGuard: []`: no side call checks a prompt generation
	 * before it owns its operation) and `side-call`, once: at its first request, or at a refusal that comes first. A
	 * background turn with a tool round is one operation over two requests, which `phase:"finish"` ends. An ephemeral
	 * capture opened at its first request names the records it holds (`captured`), read from that request's
	 * context before the call's own conversion drops any.
	 */
	#openSide(op: SideOp, captured?: string[]): void {
		if (op.opened) return;
		op.opened = true;
		this.#apply({ type: "entry", id: op.entry, kind: "explicit", role: "side", source: "direct", setupGuard: [] });
		const ephemeral = op.kind !== "branch-summary";
		this.#apply({
			type: "side-call",
			id: op.id,
			kind: ephemeral ? "ephemeral-turn" : "branch-summary",
			owner: op.entry,
			...(op.call ? { call: op.call.id } : {}),
			...(ephemeral && captured ? { recordContext: captured } : {}),
			...(op.kind === "ephemeral-hold" ? { multiRound: true } : {}),
		});
	}

	readonly #stream: StreamFn = (model, context, options) => {
		const stream = new AssistantMessageEventStream();
		this.progress++;
		if (!this.emissionOrder.includes("transport")) this.emissionOrder.push("transport");
		const ordinal = this.#nextRequest++;
		const request = `r${ordinal}`;
		const wire = transformMessages(context.messages, model as Model);
		// A run that started before a reload keeps its own input in its private context ({@link #aliasOf}).
		const loads = this.#run?.loads;
		const payload = this.#markers(wire, loads);
		const notes = this.#staleNotes(wire, context.messages);
		// Input roles a payload may hold without a mapped identity only when the session made them, never test input; a
		// tool batch's context message is an output record, a stale-result note the result it stands for.
		const items = this.#itemsOf(wire);
		// A continuation prompt's copy is named by its text's place (no identity or entry tag reaches the payload):
		// two equal ones in one payload cannot be told apart.
		const autoCopies = wire.filter(message => this.#autoTexts.has(textOf(contentOf(message))));
		if (new Set(autoCopies.map(message => textOf(contentOf(message)))).size !== autoCopies.length)
			this.#fail("HARNESS", `${request} carries two equal continuation prompt texts`);
		const unmarked = wire
			.filter(
				(message, index) =>
					(message.role === "user" || message.role === "developer") &&
					items[index]!.length === 0 &&
					this.#outputOf(message) === undefined &&
					!notes.has(message),
			)
			.map(message => JSON.stringify(message).slice(0, 160));
		if (unmarked.length > 0)
			this.#fail("SEAM", `unmapped hold-relevant message in ${request}: ${unmarked.join(" | ")}`);
		const call: ProviderCall = {
			request,
			stream,
			payload,
			records: this.#recordPath(wire, notes, loads),
			staleToolResults: [...notes.values()],
			includeInterruptedThinking: readerIncludesThinking(model as Model),
			started: false,
			ended: false,
			taken: false,
			refused: false,
			failed: false,
			open: undefined,
			responseId: ordinal % 2 === 1 ? `response-${request}` : undefined,
			disconnectAbort: undefined,
			liveSteering: options?.liveSteering,
			dispatchRefusal: options?.onDispatchRefusal,
		};
		this.#calls.push(call);
		this.#onCallOpened?.();
		options?.signal?.addEventListener(
			"abort",
			() => {
				if (call.ended) return;
				call.ended = true;
				if (!this.#connected) call.disconnectAbort = this.#disconnects;
				const aborted = reply([], "aborted", call.responseId);
				stream.push({ type: "error", reason: "aborted", error: aborted });
				// An abort settles a written request with no provider start as stopped; the product reports it here. A
				// transport refusal aborts it from inside the refusal callback: that refusal is reported first, below.
				if (!call.started && !call.refused)
					this.#apply({ type: "request-end", request: call.request, outcome: "stopped" });
				// A started call ended between dispose's onset and its seal: dispose's own Agent abort (agent-session.ts
				// 10298), which no session abort reports. The aborted terminal and the loop's
				// placeholder results for its unexecuted calls (agent-loop.ts 2052-2076, 4769-4818) bind to this request.
				else if (call.started && !call.refused && this.#draining()) {
					const run = this.#run;
					if (run && !run.ended && run.requests.includes(call.request)) run.abortedCall ??= call.request;
					this.#apply({ type: "call-aborted", request: call.request } as unknown as Event);
				}
			},
			{ once: true },
		);
		const armed = this.#armed;
		const transport = armed === "admission" || armed === "dispatch" || armed === "late";
		if (transport) this.#armed = undefined;
		this.#onPermittedRequest(call, armed !== "admission", this.#markers(context.messages, loads));
		if (armed === "late") this.#lateRefusal = () => call.dispatchRefusal?.(DISPATCH_REFUSAL);
		else if (armed === "admission" || armed === "dispatch") this.#transportRefusal(call, armed);
		return stream;
	};

	/**
	 * The transport refuses `call` through its own `onDispatchRefusal`, which aborts the request from inside the callback:
	 * the refusal goes first, then the refused end of a request the provider never started.
	 */
	#transportRefusal(call: ProviderCall, source: "admission" | "dispatch"): void {
		call.refused = true;
		this.#refuse(source, () => call.dispatchRefusal?.(DISPATCH_REFUSAL), undefined, true);
		if (call.ended && !call.started) this.#apply({ type: "request-end", request: call.request, outcome: "refused" });
	}

	/**
	 * The fake side provider (`config.sideStreamFn`): reports a request of the open side operation, starts it at once
	 * (its take) and answers with text that carries the operation's output marker (an ephemeral answer, which nothing
	 * records, carries none).
	 */
	readonly #side: StreamFn = (model, context) => {
		this.progress++;
		const stream = new AssistantMessageEventStream();
		const op = this.#sideOp ?? this.#heldOp;
		if (!op) {
			this.#fail("SEAM", "side provider call with no public side operation open");
			queueMicrotask(() => stream.fail(new Error("no side operation is open")));
			return stream;
		}
		const request = `r${this.#nextRequest++}`;
		const markers = this.#markers(context.messages);
		// The operation's own output and question are no context item: a later window carries the earlier output it
		// continues (`previousSummary` names that request), and an ephemeral or /btw request carries the side entry's
		// question, which owns the operation (all side calls exclude their own entry).
		const payload = markers.filter(id => id !== op.summary && id !== op.entry);
		this.#note(
			`side ${request}: system ${JSON.stringify(context.systemPrompt ?? "").slice(0, 60)} messages ${JSON.stringify(context.messages.map(message => `${message.role}${JSON.stringify("content" in message ? message.content : "").slice(0, 90)}`))}`,
		);
		const includeInterruptedThinking = readerIncludesThinking(model as Model);
		let start: Extract<Event, { type: "model-call-start" }>;
		if (op.kind === "compact" || op.kind === "snapcompact" || op.kind === "handoff") {
			// The side stream sees only the prompt, so the request's kind is read from the product's prompt text.
			const text = JSON.stringify(context.messages);
			const role = text.includes(TURN_PREFIX_PROMPT)
				? "turn-prefix"
				: text.includes(SHORT_SUMMARY_PROMPT)
					? "short-summary"
					: "window";
			// A window continues the stream of its last accepted window; the short summary names the merged output by
			// the last history request, then `+` and the turn-prefix request.
			const history = op.requests.findLast(earlier => earlier.role === "window")?.id;
			const turnPrefix = op.requests.find(earlier => earlier.role === "turn-prefix")?.id;
			const previous =
				role === "short-summary"
					? history && turnPrefix
						? `${history}+${turnPrefix}`
						: (history ?? turnPrefix)
					: markers.includes(op.summary)
						? op.requests.findLast(earlier => earlier.role === role)?.id
						: undefined;
			op.opened = true;
			op.requests.push({ id: request, role, context: payload });
			start = {
				type: "model-call-start",
				id: request,
				target: "side",
				sideId: op.id,
				ids: [],
				context: payload,
				includeInterruptedThinking,
				// Its report waits for the compaction's entry or end ({@link #deferred}): whether the request really
				// started after dispose's onset is read here.
				startedDisposed: this.#dispose?.begun !== undefined,
				...(role === "window" ? {} : { stream: role }),
				...(previous ? { previousSummary: previous } : {}),
			};
		} else {
			const first = !op.opened;
			this.#openSide(
				op,
				this.#recordPath(context.messages).filter(id => id !== op.summary && id !== op.entry),
			);
			// A side request submits no input of its own: the side entry owns the operation. An ephemeral turn's request
			// also reports the replies and tool results its payload holds, in order, after the call's own conversion
			// (`recordContext`), and the results that conversion sent as stale-result notes.
			const wire = op.kind === "branch-summary" ? [] : transformMessages(context.messages, model as Model);
			const notes = this.#staleNotes(wire, context.messages);
			const records =
				op.kind === "branch-summary"
					? payload
					: this.#recordPath(wire, notes).filter(id => id !== op.summary && id !== op.entry);
			start = {
				type: "model-call-start",
				id: request,
				target: "side",
				sideId: op.id,
				ids: [],
				context: payload,
				includeInterruptedThinking,
				...(records.some(id => this.#outputIds.has(id)) ? { recordContext: records } : {}),
				...(notes.size > 0 ? { staleToolResults: [...notes.values()] } : {}),
			};
			if (op.kind === "ephemeral-hold" && first) {
				this.#apply(start);
				this.#apply({ type: "payload-sent", request, context: payload });
				op.parked = { request, stream, context: payload };
				return stream;
			}
		}
		this.#apply(start);
		this.#apply({ type: "payload-sent", request, context: payload });
		const answer = () => {
			// A handoff document must open a `## Goal` section (compaction/handoff.ts:216-220).
			const text =
				op.kind === "ephemeral"
					? "side answer"
					: op.kind === "btw"
						? `Answer ${marker(op.summary)}`
						: op.kind === "handoff"
							? `## Goal\nHandoff ${marker(op.summary)}`
							: `Summary ${marker(op.summary)}`;
			const message = reply([{ type: "text", text }], "stop");
			stream.push({ type: "start", partial: message });
			this.#apply({ type: "take", request, context: payload });
			op.settled.push(request);
			stream.push({ type: "done", reason: "stop", message });
		};
		const hold = this.#sideRequestHold;
		if (hold) {
			this.#sideRequestHold = undefined;
			hold.reached.resolve(request);
			void hold.gate.promise.then(answer);
		} else queueMicrotask(answer);
		return stream;
	};

	#observeWithheld(): void {
		this.progress++;
		for (const [queue, deliverable] of [
			[this.agent.peekSteeringQueue(), this.agent.peekDeliverableSteeringQueue()],
			[this.agent.peekFollowUpQueue(), this.agent.peekDeliverableFollowUpQueue()],
		] as const) {
			const open = new Set(messageMarkers(deliverable));
			for (const id of messageMarkers(queue)) if (!open.has(id)) this.#withheld.add(id);
		}
	}

	#onPass(context: Context): void {
		this.progress++;
		this.#ensureClaimed();
		this.#pass = this.#markers(context.messages, this.#run?.loads);
		this.#withdrawnSincePass.clear();
	}

	/** Items in the Agent's queues, its undelivered queued input and its delivering batches. */
	#queuedMarkers(): string[] {
		const agent = this.agent;
		return this.#markers([
			...agent.peekSteeringQueue(),
			...agent.peekFollowUpQueue(),
			...agent.peekUndeliveredQueuedMessages(),
			...agent.peekDeliveringMessages("steering"),
			...agent.peekDeliveringMessages("followUp"),
		]);
	}

	#onRunStart(ids: string[], prompted: boolean, signal?: AbortSignal): void {
		this.progress++;
		this.#runOrdinal++;
		this.#dropAutoContinue();
		if (prompted) this.#promptPending = false;
		const control = this.#pendingControl;
		this.#pendingControl = undefined;
		this.#loopStream = undefined;
		this.#run = {
			claimed: false,
			continuation: `k${this.#nextContinuation++}`,
			control,
			scope: [],
			preparations: [],
			committed: [],
			batchInPass: false,
			aborted: false,
			abortBarrier: false,
			abortedCall: undefined,
			loads: this.#nextLoad,
			requests: [],
			origins: new Map(),
			emitted: new Map(),
			refusalGeneration: this.agent.refusalGeneration,
			signal,
			refusal: undefined,
			heldBySettlement: new Set(),
			directAfterRefusal: new Set(),
			transcriptAtClaim: this.agent.state.messages.length,
			transcriptAtRefusal: undefined,
			transcriptSeen: this.agent.state.messages.length,
			withdrawn: [],
			terminal: [],
			movedOff: new Set(),
			moved: false,
			ended: false,
		};
		if (prompted) this.#claim(ids);
	}

	#claim(ids: string[], continuation?: string): void {
		const run = this.#run!;
		run.claimed = true;
		run.scope.push(...ids);
		const ready = ids.filter(id => !this.#ready.has(id));
		if (ready.length > 0) {
			for (const id of ready) this.#ready.add(id);
			this.#apply({ type: "ready", ids: ready });
		}
		for (const id of ids) {
			this.#claimedIds.add(id);
			const counts = this.#submissions.get(id);
			if (counts) counts.claimed = true;
		}
		this.#apply({
			type: "claim",
			ids,
			...(continuation ? { continuation } : {}),
			...(run.control ? { controls: [run.control] } : {}),
		});
	}

	/**
	 * Closes what the loop left open, then claims a continue run that reached its model call with nothing dequeued,
	 * with its control if any.
	 */
	#ensureClaimed(): void {
		this.#catchUp();
		const run = this.#run;
		if (run && !run.ended && !run.claimed) {
			this.#claim(run.committed, run.committed.length > 0 ? run.continuation : undefined);
		}
	}

	#onPrepareClaim(lane: "steer" | "followUp"): string {
		this.progress++;
		this.#catchUp();
		const run = this.#run;
		const id = `p${this.#nextPreparation++}`;
		if (!run || run.ended) {
			this.#fail("HARNESS", `queued preparation ${id} outside any run`);
			return id;
		}
		run.preparations.push(id);
		// The Agent dequeues in its configured mode (one-at-a-time unless set), grouped by the session's predicate,
		// which is the model's default grouping.
		const mode = lane === "steer" ? this.agent.getSteeringMode() : this.agent.getFollowUpMode();
		this.#apply(
			run.claimed
				? { type: "prepare-claim", id, queue: lane, mode }
				: { type: "prepare-claim", id, queue: lane, mode, continuation: run.continuation },
		);
		return id;
	}

	#onPrepareCommit(claim: string, lane: "steer" | "followUp", ids: string[]): void {
		this.progress++;
		this.#commit = { claim, lane, ids };
	}

	/**
	 * The Agent queued a committed batch's delivery. Its held carry is the model's to compute (`prepare-batch` names
	 * no `carried`); what the product carried is checked from the payloads it sends.
	 */
	#onDelivery(): void {
		const commit = this.#commit;
		const run = this.#run;
		if (!commit || !run || run.ended) return;
		const delivering = messageMarkers(
			this.agent.peekDeliveringMessages(commit.lane === "steer" ? "steering" : "followUp"),
		);
		if (!commit.ids.every(id => delivering.includes(id))) return;
		this.#commit = undefined;
		run.committed.push(...commit.ids);
		if (run.claimed) {
			run.scope.push(...commit.ids);
			run.batchInPass = true;
			this.#apply({ type: "prepare-batch", ids: commit.ids, queue: commit.lane, claim: commit.claim });
			return;
		}
		// The run adopts this batch, with the held input it carries, at its first model-call pass (#onPassStart).
		this.#apply({
			type: "prepare-batch",
			ids: commit.ids,
			queue: commit.lane,
			claim: commit.claim,
			continuation: run.continuation,
		});
	}

	/**
	 * The first session hook of a model-call pass: the request's new input (items no take accepted and the product
	 * transcript did not hold when the run started) is visible before any hook can refuse. A continue run claims it
	 * here, its committed batch with the held input that batch carries; a batch committed inside a run adds its carry.
	 */
	#onPassStart(context: AgentContext): void {
		this.progress++;
		this.#catchUp();
		const run = this.#run;
		if (!run || run.ended) return;
		const history = new Set(this.#markers(this.agent.state.messages.slice(0, run.transcriptAtClaim)));
		const input = [...new Set(this.#markers(context.messages))].filter(
			id => !this.#accepted.has(id) && !history.has(id),
		);
		if (!run.claimed) {
			// A continue run adopts its committed batch with the held input that batch carries. A companion its queued
			// task's agent start built (agent-session.ts `#prepareQueuedUserTask` commit, agent.ts 1540) is derived input
			// of the batch's first item: in the run's scope, not in the adopted batch.
			const continuation = run.committed.length > 0 ? run.continuation : undefined;
			this.#claim(continuation ? input.filter(id => !this.#companions.has(id)) : input, continuation);
			for (const id of input) if (!run.scope.includes(id)) run.scope.push(id);
			return;
		}
		if (run.batchInPass) for (const id of input) if (!run.scope.includes(id)) run.scope.push(id);
		run.batchInPass = false;
	}

	/**
	 * Observations that close what the loop left open: a boundary drain the loop finished resolving, and a committed
	 * preparation the Agent dropped before queuing its delivery (its claim went back to the queue head).
	 */
	#catchUp(): void {
		this.#finishDrain();
		const commit = this.#commit;
		if (commit) {
			this.#commit = undefined;
			this.#apply({ type: "prepare-release", claim: commit.claim });
		}
		// Live input the provider declined goes out at the run's next boundary as an ordinary steering batch
		// (agent-loop.ts:2218-2229): the first observation after the response recommits it.
		if (this.#declined.length > 0 && !this.openCall) {
			const ids = this.#declined;
			this.#declined = [];
			this.#run?.scope.push(...ids);
			this.#apply({ type: "prepare-deferred-live", ids });
		}
	}

	#wrapAsides(
		provider: (boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>,
	): (boundary: AsideBoundary) => Promise<AsideMessage[]> {
		return async boundary => this.#onBoundaryDrain(boundary, await provider(boundary));
	}

	#onBoundaryDrain(boundary: AsideBoundary, entries: AsideMessage[]): AsideMessage[] {
		this.progress++;
		this.#catchUp();
		this.#ensureClaimed();
		const run = this.#run;
		const drain: Drain = { id: `b${this.#nextDrain++}`, pending: 0, held: [], offers: [] };
		this.#drain = drain;
		this.#apply({ type: "boundary-drain", id: drain.id, boundary });
		if (run) run.transcriptSeen = this.agent.state.messages.length;
		// The session ends every drain with producer thunks (guide, memory, todo, image description) that build
		// nothing unless their producer has content; a model unit is an entry that builds an item.
		return entries.map(entry => {
			if (typeof entry !== "function") {
				// The loop takes a ready entry as it is, in order, without a call the adapter could see.
				const ids = this.#markers([entry]);
				if (ids.length > 0) drain.pending++;
				run?.scope.push(...ids);
				return entry;
			}
			const build = (() => {
				this.#flushBuilds(drain);
				const message = entry();
				// Every producer notice is a fresh item, also when an earlier one had the same text.
				const producer = message?.role === "custom" ? boundaryProducers[message.customType] : undefined;
				const offered =
					producer !== undefined && message?.role === "custom"
						? this.#offerProducer(drain, message.customType, textOf(message.content), message.display, producer)
						: undefined;
				// Repeated notices share their text: the session's own object names this one wherever it is passed on.
				if (offered !== undefined && message) {
					this.#directiveMessages.set(message, offered);
					this.#unmarked.push({ message, id: offered });
				}
				const ids = offered !== undefined ? [offered] : message ? this.#markers([message]) : [];
				if (ids.length > 0 && this.#drain === drain) {
					this.#apply({ type: "boundary-build", drain: drain.id, count: 1 });
				}
				run?.scope.push(...ids);
				// A built IRC or step record the loop discards (agent-loop.ts `discardAsidesAndThrow`, synchronous) is given
				// back through its own discard hook, which the product puts on it: that call is
				// the record's `drain-discard-built`, after the refusal and before the run's early ending. A built yield
				// delivery keeps its own hook unwatched (its no-ids discard), and the session may freeze it.
				const discard = message?.[ASIDE_MESSAGE_DISCARD];
				const givenBack =
					ids.length > 0 && (producer?.kind === "step-notice" || ids.every(id => this.#sources.get(id) === "irc"));
				if (message && discard && givenBack) {
					const observed = (error: Error): void => {
						this.#apply({ type: "drain-discard-built", drain: drain.id, ids });
						if (run?.refusal) for (const id of ids) this.#heldAsides.add(id);
						if (run) run.scope = run.scope.filter(id => !ids.includes(id));
						discard.call(message, error);
					};
					// The session defines the hook read-only and configurable (agent-session.ts 3842-3850), so it is replaced
					// with the same attributes.
					const own = Object.getOwnPropertyDescriptor(message, ASIDE_MESSAGE_DISCARD);
					const wrapped = own
						? Reflect.defineProperty(message, ASIDE_MESSAGE_DISCARD, { ...own, value: observed })
						: Reflect.set(message, ASIDE_MESSAGE_DISCARD, observed);
					if (!wrapped)
						this.#fail("SEAM", `built record [${ids.join(",")}] has a discard hook the adapter cannot wrap`);
				}
				return message;
			}) as AsideThunk;
			build[ASIDE_MESSAGE_DISCARD] = entry[ASIDE_MESSAGE_DISCARD];
			return build;
		});
	}

	/**
	 * A boundary producer's notice a drain's thunk built (the mid-run todo nudge, the eval prelude guide, the Python
	 * memory notice): the producer was pending before the drain, but the session makes its notice only as the loop
	 * resolves the drain's entries, so the notice's `derived` and `boundary-offer` go in ahead of the drain's held
	 * events. The session marks it derived input of the run's work with no input owner (AS `markDerived`, aside
	 * provider), so it is `derived{owner:{run}}` with the display flag the thunk built it with: the
	 * run the model opened at the claim the adapter reported, which the request it joins settles. The notice carries no
	 * marker: its text names it from then on.
	 */
	#offerProducer(
		drain: Drain,
		customType: string,
		text: string,
		display: boolean,
		producer: BoundaryProducer,
	): string | undefined {
		const run = this.expected.run?.id;
		if (!drain.held || run === undefined) {
			this.#fail("HARNESS", `boundary producer ${customType} with no open drain ${drain.id} or run`);
			return undefined;
		}
		const id = `n${String(this.#nextNotice++).padStart(2, "0")}`;
		this.#directiveOf(text, id);
		drain.offers.push(
			{ type: "derived", id, owner: { run }, kind: producer.kind, customType, display, expiry: "record" },
			{ type: "boundary-offer", id, source: producer.source },
		);
		this.#note(`boundary producer ${producer.source}: ${customType} as ${id}, run ${run}`);
		return id;
	}

	#flushBuilds(drain: Drain): void {
		if (drain.pending === 0 || this.#drain !== drain) return;
		const count = drain.pending;
		drain.pending = 0;
		this.#apply({ type: "boundary-build", drain: drain.id, count });
	}

	/** Applies a drain's producer offers, then the drain events it held back. */
	#releaseDrain(drain: Drain): void {
		const held = drain.held ?? [];
		drain.held = undefined;
		for (const event of [...drain.offers, ...held]) this.#apply(event);
	}

	#finishDrain(): void {
		const drain = this.#drain;
		if (!drain) return;
		this.#flushBuilds(drain);
		this.#releaseDrain(drain);
		this.#drain = undefined;
		this.#apply({ type: "boundary-finish", drain: drain.id });
	}

	#onEnqueue(id: string, lane: "steer" | "followUp"): void {
		this.progress++;
		if (this.#queued.has(id)) {
			this.#note(`agent.${lane} again for ${id}`);
			return;
		}
		this.#queued.add(id);
		this.#ready.add(id);
		this.#checkPath(id, "queued");
		this.#apply({ type: "enqueue", id, queue: lane });
	}

	/**
	 * Reports the request the provider received; `sent` is false for one its transport refused before the payload.
	 * `received` is the handoff context, which names the request's input and context; its records are the payload after
	 * pi-ai's conversion drops (`recordContext`), required once they hold an output record.
	 */
	#onPermittedRequest(call: ProviderCall, sent: boolean, received: string[]): void {
		const run = this.#run;
		const pass = this.#pass;
		this.#pass = undefined;
		if (!run || run.ended || !pass) {
			this.#fail("SEAM", `provider call ${call.request} with no observed run pass`);
			return;
		}
		const kept = pass.filter(id => !this.#withdrawnSincePass.has(id));
		if (JSON.stringify(kept) !== JSON.stringify(received)) {
			this.#fail(
				"SEAM",
				`${call.request} received [${received.join(",")}] != its pass [${pass.join(",")}] less input withdrawn since [${[...this.#withdrawnSincePass].join(",")}]`,
			);
			return;
		}
		run.requests.push(call.request);
		// A withdrawn batch stays among the input an early ending of its preparation settles; the request prepared again
		// without it ends that preparation.
		run.scope = run.scope.filter(id => !run.withdrawn.includes(id));
		run.withdrawn = [];
		// New input: items no take delivered, other than records the product transcript already held when the run
		// started (an aborted run's direct prompt stays history); a record withheld in place, by a refused batch or a
		// terminal refusal of its own request, is carried as new input, under a reload's fresh ID too.
		const history = new Set(this.#markers(this.agent.state.messages.slice(0, run.transcriptAtClaim), run.loads));
		const loaded = new Map([...this.#aliases].map(([marker, current]) => [current, marker]));
		const held = (id: string) =>
			[id, loaded.get(id) ?? id].some(record => this.#withholdEmitted.has(record) || this.#heldInPlace.has(record));
		const ids = [...new Set(received.filter(id => !this.#accepted.has(id) && (!history.has(id) || held(id))))];
		this.#apply({
			type: "model-call-start",
			id: call.request,
			target: "run",
			ids,
			context: received,
			includeInterruptedThinking: call.includeInterruptedThinking,
			...(call.records.some(id => this.#outputIds.has(id)) ? { recordContext: call.records } : {}),
			...(call.staleToolResults.length > 0 ? { staleToolResults: call.staleToolResults } : {}),
		});
		// Each input's origin is the first request of the run whose model call named it. A continuation prompt is new
		// input of its first request by the identity its loop emitted.
		for (const id of ids) {
			if (this.#autoIds.has(id) && !run.emitted.has(id)) {
				this.#fail("HARNESS", `${call.request} names continuation ${id} as new input its loop never emitted`);
				return;
			}
			if (!run.origins.has(id)) run.origins.set(id, call.request);
		}
		// The loop calls `onModelCallHandoff` and then this stream function in one step (agent-loop.ts:2721-2722).
		this.#apply({ type: "request-written", request: call.request, ids });
		if (sent) this.#apply({ type: "payload-sent", request: call.request, context: [...call.payload] });
	}

	/** The Agent accepted the started request: its `take`. Returns that request. */
	#onInputSent(ids: string[]): string | undefined {
		this.progress++;
		const call = this.#calls.findLast(candidate => candidate.started && !candidate.taken);
		if (!call) {
			this.#fail("SEAM", `onInputSent [${ids.join(",")}] with no started provider call`);
			return undefined;
		}
		const request = this.events.find(
			(event): event is Extract<Event, { type: "model-call-start" }> =>
				event.type === "model-call-start" && event.id === call.request,
		);
		// onInputSent names the request's turn input; a record withheld in place since an earlier run rides in its
		// history position and reaches the provider without being turn input again.
		const earlier = new Set(this.#markers(this.agent.state.messages.slice(0, this.#run?.transcriptAtClaim ?? 0)));
		if (
			request &&
			(ids.some(id => !request.ids.includes(id)) || request.ids.some(id => !ids.includes(id) && !earlier.has(id)))
		) {
			this.#fail(
				"SEAM",
				`onInputSent [${ids.join(",")}] differs from ${call.request} ids [${request.ids.join(",")}]`,
			);
		}
		call.taken = true;
		for (const id of call.payload) {
			this.#accepted.add(id);
			this.#withheld.delete(id);
		}
		this.#apply({ type: "take", request: call.request, context: [...call.payload] });
		if (this.#run) this.#run.transcriptSeen = this.agent.state.messages.length;
		return call.request;
	}

	/**
	 * The adapter's own model-call hook, after the session's: fires an armed live-run refusal, or parks the pass for
	 * `pass park` until `pass release`, `settle` or the run's abort lets it go on (an aborted pass must still reach the
	 * loop's abort handling).
	 */
	#beforeModelCall(signal: AbortSignal | undefined, onRefusal: (error: unknown) => void): Promise<void> | undefined {
		this.progress++;
		this.#ensureClaimed();
		if (this.#armed === "live-run") {
			this.#armed = undefined;
			this.#note(`live-run hook: product transcript [${this.#markers(this.agent.state.messages).join(",")}]`);
			this.#refuse("live-run", () => onRefusal(REFUSAL));
			throw REFUSAL;
		}
		if (!this.#parkNext || signal?.aborted) return undefined;
		this.#parkNext = false;
		const parked = Promise.withResolvers<void>();
		const release = (): void => {
			if (this.#parkedPass !== release) return;
			this.#parkedPass = undefined;
			this.progress++;
			parked.resolve();
		};
		this.#parkedPass = release;
		signal?.addEventListener("abort", release, { once: true });
		this.#note(`pass parked: undelivered [${this.#markers(this.agent.peekUndeliveredQueuedMessages()).join(",")}]`);
		return parked.promise;
	}

	/**
	 * Fires a refusal callback and reports it with the acceptance the Agent's refusal count shows. `ofRequest` marks a
	 * refusal of the run's latest request (the transport's), not of a pass that has no request yet.
	 */
	#refuse(source: RefusalSource, fire: () => void, preparation?: string, ofRequest = false, target?: "run"): void {
		const before = this.agent.refusalGeneration;
		fire();
		const after = this.agent.refusalGeneration;
		this.#lastGeneration = after;
		this.#refusals++;
		this.#recordRefusal(source, after > before, preparation, ofRequest, target);
	}

	/**
	 * `run` overrides the target the run's progress gives: the memory hook's refusal targets the run. Every
	 * source the adapter fires through a refusal callback is a terminal refusal; an accepted one gets a
	 * fresh identity, which its saved refusal row names.
	 */
	#recordRefusal(
		source: RefusalSource,
		accepted: boolean,
		preparation?: string,
		ofRequest = false,
		run?: "run",
	): void {
		// A settlement already pending came before this refusal: it is reported, and classed, before the run's refusal.
		this.#flushInputBatch();
		const view = this.#run;
		const target =
			preparation !== undefined
				? "claim"
				: view && !view.ended
					? (run ?? (view.requests.length === 0 ? "claim" : "run"))
					: "none";
		const id = accepted ? this.#newRefusalId() : undefined;
		if (view && !view.ended && id !== undefined) {
			view.refusal = { source, request: view.requests.length - (ofRequest ? 1 : 0), id };
			view.transcriptAtRefusal = this.agent.state.messages.length;
		}
		this.#apply({
			type: "refusal",
			kind: "terminal",
			...(id !== undefined ? { id } : {}),
			source,
			target,
			...(preparation !== undefined ? { preparation } : {}),
			...(accepted ? {} : { accepted: false }),
		});
	}

	#newRefusalId(): string {
		return `f${this.#nextRefusal++}`;
	}

	/**
	 * The Agent's dequeue hook (`addBeforeQueuedMessageDequeueHook`), armed `dequeue`: refuses the batch the dequeue
	 * would take. The hook runs before the batch has a preparation, so the adapter opens the model's claim preparation
	 * here; the lane is the one the loop dequeues first, steering while it holds deliverable input (agent.ts:2794-2801).
	 */
	#beforeDequeue(onRefusal: (error: unknown) => void): void {
		this.progress++;
		if (this.#armed !== "dequeue") return;
		this.#armed = undefined;
		const lane = this.agent.peekDeliverableSteeringQueue().length > 0 ? "steer" : "followUp";
		const claimed = this.#run?.claimed === true;
		const preparation = this.#onPrepareClaim(lane);
		this.#refuse(
			claimed ? "dequeue-during-run" : "dequeue-before-run",
			() => onRefusal(DEQUEUE_REFUSAL),
			preparation,
		);
		throw DEQUEUE_REFUSAL;
	}

	/**
	 * The host's dropped-prompt hook (`setPromptDropped`): the session hands a prompt back here, and the entry's own
	 * result reports it dropped with its phase ({@link #dropPhase}) and, as the optional `dropReason`, the reason the
	 * hand-back carried (`SESSION_DISPOSED_DROP_REASON` once disposal began, none for an abort
	 * alone). Kept with it: the product frames of this call's stack, which name the drop site, and whether the cost
	 * gate's setup refusal came with it. A refused call's hand-back after dispose's onset is that call's
	 * ({@link #refusedCall}), and it notes whether it came before the call returned.
	 */
	#onPromptDropped(prompt: DroppedPrompt): void {
		this.progress++;
		const text = prompt.text;
		const refused = this.#refusedCalls.find(candidate => candidate.text === text && candidate.dropped === undefined);
		if (refused) {
			refused.dropped = prompt;
			refused.late = refused.returned;
			this.#note(`refused call handed back${refused.late ? " after its call returned" : ""}: ${text}`);
			return;
		}
		this.#note(`dropped prompt handed back: ${text}`);
		const stack = (new Error().stack ?? "")
			.split("\n")
			.filter(frame => frame.includes("agent-session.ts"))
			.map(frame => frame.trim().replace(/\(.*\/src\/session\//, "("))
			.join(" < ");
		const costCapRefused = this.#setupCostCapRefused();
		const [id] = markersIn(text);
		if (id === undefined) {
			this.#fail("SEAM", `unclassified drop: ${text} at ${stack}`);
			return;
		}
		this.#drops.set(id, {
			stack,
			refused: costCapRefused,
			...(prompt.reason ? { reason: prompt.reason } : {}),
			...(prompt.followUps
				? { followUps: prompt.followUps.flatMap(f => markersIn(typeof f === "string" ? f : f.text)) }
				: {}),
		});
	}

	/**
	 * The phase of an input's drop, from the context of the call that handed it back: with
	 * the cost gate's setup refusal, `refused`; otherwise an abort or reset since the entry cancelled it, a person or
	 * custom prompt at its setup, a `sendUserMessage` at a site its entry path leaves (held: the prompt
	 * generation `#keepPromptForExplicitRequest` captures and passes through `#keepForExplicitRequest` to
	 * `#queueUserMessage`'s check, agent-session.ts 12993-13026 -> 15522, or the hold's park; a prompt whose
	 * dispatch came back held is kept the same way with its preflight generation, 13711-13729; streaming: 13176 or 13234;
	 * idle: 13176, 13284 or 13415, 13317, 13400). With neither the drop has no observed cause: the run fails as an
	 * unclassified drop carrying the callback's product stack, never as an unobserved stale commit.
	 */
	#dropPhase(id: string, refused: boolean, stack: string, path: EntryPath | "prompt"): DropPhases | undefined {
		if (refused) return "refused";
		if (this.#submissions.get(id)?.cancels === this.#cancels) {
			this.#fail("SEAM", `unclassified drop of ${id} at ${stack}`);
			return undefined;
		}
		if (path === "prompt") return "turn-setup";
		if (path === "kept") return ["turn-setup", "hold-park"];
		return path === "queued" ? ["turn-setup", "queue-admission"] : ["turn-setup", "queue-admission", "hold-park"];
	}

	/**
	 * The cost gate armed while idle refused a prompt's setup: `costCapRefusal` announces it (agent-session.ts:5198-5204),
	 * the public evidence of a session refusal, which leaves the Agent's refusal count alone (`target:"none"`).
	 */
	#setupCostCapRefused(): boolean {
		const costCap = this.session.costCapRefusal;
		if (this.#armed !== "cost-cap" || costCap === undefined || costCap === this.#lastCostCapRefusal) return false;
		this.#armed = undefined;
		this.#lastCostCapRefusal = costCap;
		cfgSessionMaxCost.override(this.session.settings, 1_000_000);
		this.#recordSessionRefusal("cost-cap");
		return true;
	}

	/**
	 * A prompt whose setup the usage check denied rejects with that denial (the session rethrows it rather than
	 * handing the prompt back); the rejection is the public evidence of the session refusal.
	 */
	#onPromptRejected(error: unknown): void {
		if (error !== DENIAL || this.#setupRefusal === undefined) return;
		this.#setupRefusal = undefined;
		this.#recordSessionRefusal("usage-preflight");
	}

	#recordSessionRefusal(source: RefusalSource): void {
		this.#refusals++;
		this.#sessionRefusals++;
		this.#apply({ type: "refusal", kind: "terminal", id: this.#newRefusalId(), source, target: "none" });
	}

	/**
	 * A marked message the session records while no run is open is a no-turn record (`#recordWithoutTurn`, which emits
	 * its message events): a yield delivery while a user interrupt is in effect or the client defers turns (route
	 * idle-yield, agent-session.ts:3553/3566), an IRC record folded after an interrupt (stranded-interrupt), background
	 * input a starting prompt folds in before its claim (prompt-idle), or the records of an IRC wake that dispose's onset
	 * overtook before the wake took the agent (disposed-wake; agent-session.ts 2861-2864). The onset's own flush (10078)
	 * inside the `beginDispose` call-through is {@link #foldOnsetFlush}.
	 */
	#onRecordWithoutTurn(message: AgentMessage): void {
		if ((this.#run && !this.#run.ended) || this.agent.state.isStreaming) return;
		for (const id of this.#markers([message])) {
			const source = this.#sources.get(id);
			if (source === "irc" && this.#beginningDispose) {
				this.#foldOnsetFlush(id);
				continue;
			}
			const route =
				source === "irc" && this.#dispose?.begun !== undefined
					? "disposed-wake"
					: this.#promptPending
						? "prompt-idle"
						: source === "yield"
							? "idle-yield"
							: source === "irc" && this.#interruptInEffect
								? "stranded-interrupt"
								: undefined;
			if (!route) {
				this.#fail("SEAM", `no-turn record of ${id} with no mapped route`);
				return;
			}
			this.#apply({
				type: "fold",
				ids: [id],
				disposition: "record",
				route,
				...this.#bindCall([id]),
			} as unknown as Event);
		}
	}

	/**
	 * The onset's own IRC flush (agent-session.ts 10078; irc-bridge.ts 408-413) inside the `beginDispose` call-through,
	 * with or without a run open: a record-only `fold` on route dispose-irc bound to the dispose call, before
	 * `dispose-begun`, never a settlement.
	 */
	#foldOnsetFlush(id: string): void {
		const call = this.#dispose?.call;
		call?.pending.delete(id);
		this.#apply({
			type: "fold",
			ids: [id],
			disposition: "record",
			route: "dispose-irc",
			...(call ? { call: call.id } : {}),
		} as unknown as Event);
	}

	/**
	 * A successful assistant reply to the run's current request, at its `message_end`: the session persists it right
	 * after (agent.ts appends, then emits, with nothing observable between), which is `reply-record` with the reply's
	 * own record identity, the IDs of the tool calls it makes and its content flags (a text block exists;
	 * `!isEmptyErrorTurn`, the session's test for a turn worth saving). A refused reply records no reply; an aborted,
	 * errored or truncated one is a terminal record ({@link #onTerminal}).
	 */
	#onReply(message: AgentMessage): void {
		const run = this.#run;
		if (
			message.role !== "assistant" ||
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			message.stopReason === "length"
		)
			return;
		if (!run || run.ended || run.aborted) return;
		const request = run.requests.at(-1);
		if (request === undefined || !this.#calls.some(call => call.request === request && call.taken)) return;
		if (replyRequest(message) !== request) {
			this.#fail("SEAM", `reply to ${replyRequest(message) ?? "no request"} ended while ${request} was current`);
			return;
		}
		const id = this.#newOutput("a", `reply:${request}`);
		const toolCalls = message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
		for (const call of toolCalls) this.#toolCalls.set(call, request);
		this.#apply({
			type: "reply-record",
			request,
			record: {
				id,
				...(toolCalls.length > 0 ? { toolCalls } : {}),
				...contentFlags(message),
			},
		});
	}

	/**
	 * An ended or failed turn of the open, claimed, unrefused run at its `message_end`: `terminal-record`, under a fresh
	 * output ID its saved key maps to from then on. It is an aborted, errored or truncated reply, or a turn the loop ended
	 * before its next request (an abort before the call, the withdrawn gate stop). It answers the provider call open when
	 * the abort came, or the call the `fail` answer ended; the fake provider ends a call with nothing else, so any other
	 * such turn is the loop's own and answers no request. A refusal reply is the run's refusal, which names no record. The
	 * record carries the content flags of {@link #onReply}, the tool calls a turn that answers a request kept, and the
	 * three facts by which the session's conversion drops an empty interrupted turn (session/messages.ts 1365-1371),
	 * computed with that inline predicate's exported parts.
	 */
	#onTerminal(message: AgentMessage): void {
		if (message.role !== "assistant") return;
		const outcome = message.stopReason;
		if (outcome !== "aborted" && outcome !== "error" && outcome !== "length") return;
		const run = this.#run;
		if (!run || run.ended || run.refusal || message.errorDispatchRefused === true) return;
		if (!run.claimed) {
			this.#note(`${outcome} turn of a run that claimed nothing: no record`);
			return;
		}
		const key = sessionMessagePersistenceKey(message);
		if (key === undefined || this.#outputs.has(key)) {
			this.#fail("HARNESS", `terminal turn with no saved key of its own: ${key}`);
			return;
		}
		const failed = this.#calls.findLast(
			call =>
				call.failed && run.requests.includes(call.request) && !run.terminal.some(t => t.request === call.request),
		);
		const request = run.abortedCall ?? failed?.request;
		run.terminal.push({ message, key, outcome, request });
		const id = this.#newOutput("a", key);
		if (outcome === "error") this.#failedReplies.push({ id, errorId: message.errorId });
		const toolCalls =
			request === undefined ? [] : message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
		for (const call of toolCalls) this.#toolCalls.set(call, request!);
		this.#apply({ type: "terminal-record", record: this.#terminalRecord(message, id, outcome, request, toolCalls) });
		// The session appends an interrupted-thinking custom in this same handling (agent-session.ts 6947-6955); the
		// mock provider streams no reasoning, so the adapter maps none and stops at one.
		const after = this.agent.state.messages.at(-1);
		if (after?.role === "custom" && after.customType === "interrupted-thinking")
			this.#fail("SEAM", `interrupted-thinking custom after terminal record ${id}: not mapped`);
	}

	#terminalRecord(
		message: AssistantMessage,
		id: string,
		outcome: TerminalOutcome,
		request: string | undefined,
		toolCalls: readonly string[],
	): Extract<TerminalRecord, { role: "assistant" }> {
		return {
			id,
			...(request !== undefined ? { request } : {}),
			role: "assistant",
			outcome,
			...contentFlags(message),
			...(toolCalls.length > 0 ? { toolCalls: [...toolCalls] } : {}),
			userInterrupted: outcome === "aborted" && isUserInterruptAbort(message),
			requestControls: message.requestControls !== undefined,
			strippedEmpty: (demoteInterruptedThinking(message)?.strippedContent ?? message.content).length === 0,
		};
	}

	/**
	 * A tool result of a reported reply or terminal record, at its `message_end`, while its run goes on unrefused:
	 * `tool-record`, in emission order, with whether its content has a non-blank text part (`nonblankText`, the
	 * stale-result note condition of transform-messages.ts 1809-1812; credential redaction keeps text non-empty). The
	 * model decides whether the session persists it now or keeps it with the run until a later reply records the chain
	 * a live branch or navigation left out. The result the loop pairs with an unrun call of an aborted or
	 * errored turn (agent-loop.ts 2051-2090) is a record too. The synthetic result of a call a
	 * classifier refusal named is a refused tool record, diagnostic only. Any other result of an aborted
	 * or refused run is no record of that run.
	 */
	#onToolResult(message: AgentMessage): void {
		if (message.role !== "toolResult") return;
		const nonblankText = message.content.some(part => part.type === "text" && part.text.trim() !== "");
		const refused = this.#classifierCalls.get(message.toolCallId);
		if (refused !== undefined) {
			const id = this.#newOutput("u", `tool:${message.toolCallId}`);
			this.#apply({
				type: "tool-record",
				request: refused,
				id,
				toolCall: message.toolCallId,
				nonblankText,
				refused: true,
			});
			return;
		}
		const run = this.#run;
		const request = this.#toolCalls.get(message.toolCallId);
		const terminal = run?.terminal.some(
			turn =>
				turn.request !== undefined &&
				turn.message.content.some(part => part.type === "toolCall" && part.id === message.toolCallId),
		);
		if (!run || run.ended || (run.aborted && !terminal) || run.refusal || request === undefined) {
			this.#note(`tool result ${message.toolCallId} outside its run's record`);
			return;
		}
		const id = this.#newOutput("u", `tool:${message.toolCallId}`);
		this.#batchRequest = request;
		this.#apply({
			type: "tool-record",
			request,
			id,
			toolCall: message.toolCallId,
			nonblankText,
		});
	}

	/**
	 * A tool batch's context message at its `message_end` (agent-loop.ts `injectExecutionAdditionalContext`: an
	 * agent-attributed developer message right after the batch's results, `createAdditionalContextMessage`):
	 * `tool-context` of the request whose reply made the calls, an output record its saved key names from
	 * then on. `batch` is the request of the results the previous `message_end` reported.
	 */
	#onToolContext(message: AgentMessage, batch: string | undefined): void {
		if (message.role !== "developer" || message.attribution !== "agent" || batch === undefined) return;
		if (this.#markers([message]).length > 0) return;
		const run = this.#run;
		if (!run || run.ended || run.aborted || run.refusal) return;
		const key = sessionMessagePersistenceKey(message);
		if (key === undefined || this.#outputs.has(key)) {
			this.#fail("HARNESS", `tool batch context with no saved key of its own: ${key}`);
			return;
		}
		this.#apply({ type: "tool-context", request: batch, id: this.#newOutput("x", key) });
	}

	#newOutput(prefix: "a" | "u" | "x", key: string): string {
		const id = `${prefix}${String(this.#nextOutput++).padStart(2, "0")}`;
		this.#outputs.set(key, id);
		this.#outputIds.add(id);
		return id;
	}

	/**
	 * The output record a message stands for, when the adapter reported one: a reply by the request it names, a tool
	 * result by its call, and a turn that names no request (an aborted or errored reply, the loop's gate stop) or a tool
	 * batch's context message by the key the product itself matches a saved message with (turn-persistence.ts
	 * `sessionMessagePersistenceKey`), which the live view, the persisted entry, a reload and a wire copy all keep.
	 */
	#outputOf(message: { role: string }): string | undefined {
		if (message.role === "toolResult" && "toolCallId" in message && typeof message.toolCallId === "string")
			return this.#outputs.get(`tool:${message.toolCallId}`);
		if (message.role !== "assistant" && message.role !== "developer") return undefined;
		const request = replyRequest(message);
		const reply = request === undefined ? undefined : this.#outputs.get(`reply:${request}`);
		if (reply !== undefined) return reply;
		const key = sessionMessagePersistenceKey(message as AgentMessage);
		return key === undefined ? undefined : this.#outputs.get(key);
	}

	/**
	 * The record order of `messages`: each message's items ({@link #markers}), or the reported output record a message
	 * stands for ({@link #outputOf}). An output the adapter reported no record for (a refused turn, a side turn's own call
	 * and result, an unrun-tool filler) has no identity here.
	 */
	#recordPath(messages: readonly { role: string }[], notes?: ReadonlyMap<object, string>, loads?: number): string[] {
		return this.#recordsOf(messages, notes, loads).flat();
	}

	/** The records of each message of `messages` ({@link #recordPath}). */
	#recordsOf(messages: readonly { role: string }[], notes?: ReadonlyMap<object, string>, loads?: number): string[][] {
		return this.#itemsOf(messages).map((markers, at) => {
			const note = notes?.get(messages[at]!);
			if (note !== undefined) return [note];
			if (markers.length > 0) return markers.map(id => this.#aliasOf(id, loads));
			const output = this.#outputOf(messages[at]!);
			return output === undefined ? [] : [output];
		});
	}

	/**
	 * The stale-result notes of a converted payload (`isSyntheticUser`; transform-messages.ts 1769-1823): each names the
	 * tool call of the one input tool result it stands for, which the payload no longer carries as a result, and maps to
	 * that result's record (`staleToolResults`). A note is matched by that ID, never by its text, so the input's tool call
	 * IDs must be unique.
	 */
	#staleNotes(wire: readonly { role: string }[], input: readonly { role: string }[]): Map<object, string> {
		const notes = new Map<object, string>();
		const results = (messages: readonly { role: string }[]) =>
			messages.flatMap(message =>
				message.role === "toolResult" && "toolCallId" in message && typeof message.toolCallId === "string"
					? [message.toolCallId]
					: [],
			);
		const inputResults = results(input);
		const wireResults = results(wire);
		for (const message of wire) {
			if (message.role !== "user" || !isSyntheticUser(message)) continue;
			const toolCall = STALE_NOTE_ID.exec(textOf(contentOf(message)))?.[1];
			if (toolCall === undefined) continue;
			const record = this.#outputs.get(`tool:${toolCall}`);
			if (
				new Set(inputResults).size !== inputResults.length ||
				!inputResults.includes(toolCall) ||
				wireResults.includes(toolCall) ||
				record === undefined
			) {
				this.#fail(
					"SEAM",
					`stale-result note for ${toolCall} maps to no one unpaired reported result: input results [${inputResults.join(",")}], wire results [${wireResults.join(",")}]`,
				);
				continue;
			}
			notes.set(message, record);
		}
		return notes;
	}

	/**
	 * The loop's gate-stop reply for a request a withdrawal left nothing to send (agent-loop.ts
	 * `WithdrawnInputInterruption`: no other input and no answered context, so no model call): the model's withdrawn
	 * stop, naming the input that request was prepared with and recording nothing.
	 * The run-end follows when the run settles.
	 */
	#onWithdrawnStop(message: AgentMessage): void {
		if (message.role !== "assistant" || message.stopReason !== "aborted" || message.errorMessage !== WITHDRAWN_STOP)
			return;
		const run = this.#run;
		if (!run || run.ended) {
			this.#fail("SEAM", "withdrawn stop with no open run");
			return;
		}
		this.#catchUp();
		const ids = run.withdrawn.filter(id => !this.#accepted.has(id));
		run.withdrawn = [];
		this.#pass = undefined;
		this.#apply({ type: "turn-end-before-permission", ids, outcome: "gated", recorded: [], stopCause: "withdrawn" });
	}

	/** A `message_end` the session forwarded ({@link create}). */
	#onMessageEnd(message: AgentMessage): void {
		this.progress++;
		const batch = this.#batchRequest;
		this.#batchRequest = undefined;
		if (message.role === "assistant" && message.stopReason === "error")
			for (const call of this.#failedEnds.splice(0))
				this.#apply({ type: "request-end", request: call.request, outcome: "failed" });
		this.#onWithdrawnStop(message);
		if (!this.#onClassifierRefusal(message)) this.#onTerminal(message);
		this.#onRefusalRow(message);
		this.#onReply(message);
		this.#onToolResult(message);
		this.#onToolContext(message, batch);
		this.#onRecordWithoutTurn(message);
		this.#checkPersistenceKey(message, this.#recordOf(message), "message_end");
	}

	/**
	 * Distinct records never share the product's message identity. The product counts a
	 * message already saved when an entry on the branch has its `sessionMessagePersistenceKey` and the same content, and
	 * for an assistant the same error message (agent-session.ts 6343-6364; turn-persistence.ts 41-96), so it would save
	 * two such records as one; the model has no key fields. Such a pair is outside the domain, so the run fails as
	 * HARNESS. One key with different content is two messages to the product too, and passes. Checked at every
	 * `message_end` and every save; the notes name the key.
	 */
	#checkPersistenceKey(message: AgentMessage, record: string | undefined, where: "message_end" | "save"): void {
		if (record === undefined) return;
		const key = sessionMessagePersistenceKey(message);
		if (key === undefined) return;
		const seen = this.#persistenceKeys.get(key) ?? [];
		if (seen.some(entry => entry.record === record)) return;
		const twin = seen.find(
			entry =>
				sameMessageContent(entry.message, message) &&
				!(
					entry.message.role === "assistant" &&
					message.role === "assistant" &&
					entry.message.errorMessage !== message.errorMessage
				),
		);
		seen.push({ record, message });
		this.#persistenceKeys.set(key, seen);
		if (!twin) return;
		this.#note(`persistence key ${key} and content of ${twin.record} again for ${record} at its ${where}`);
		this.#fail("HARNESS", `records ${twin.record} and ${record} share one persistence key and content at a ${where}`);
	}

	/**
	 * The deferred classifier arm's refused reply (turn-recovery.ts `isClassifierRefusal`): `refusal{kind:"classifier"}`
	 * of the request it answered, with the IDs of the tool calls it carried, then the request's failed end. It names no
	 * terminal record: the session keeps it out of the transcript and journals only a
	 * non-context provider-refusal custom entry, which stays untracked.
	 */
	#onClassifierRefusal(message: AgentMessage): boolean {
		if (message.role !== "assistant" || !TurnRecovery.prototype.isClassifierRefusal(message)) return false;
		const call = this.#classifierCall;
		this.#classifierCall = undefined;
		if (!call) {
			this.#fail("SEAM", "classifier refusal with no deferred classifier arm");
			return true;
		}
		const toolCalls = message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
		for (const toolCall of toolCalls) {
			if (this.#classifierCalls.has(toolCall)) {
				this.#fail("SEAM", `classifier refusal repeats tool call ${toolCall}`);
				return true;
			}
			this.#classifierCalls.set(toolCall, call.request);
		}
		this.#apply({
			type: "refusal",
			kind: "classifier",
			id: this.#newRefusalId(),
			source: "live-run",
			target: "run",
			request: call.request,
			classifierToolCalls: toolCalls,
		});
		// A request the provider's `start` already took has no unaccepted ending (refusal-hold-model.ts 5047-5060,
		// 5742-5746): only an untaken one ends failed.
		if (!call.taken) this.#apply({ type: "request-end", request: call.request, outcome: "failed" });
		return true;
	}

	/**
	 * A terminal refusal's turn (`errorDispatchRefused`, agent.ts 3475-3495) names the run's accepted refusal: the session
	 * journals it as an empty error (persistTerminalEmptyErrorTurn), which is that refusal's row ({@link #onEntryAppended}).
	 * The cost gate refuses with no callback the adapter sees, so its refusal is reported at the loop's `agent_end`, after
	 * this turn: the turn waits for it there ({@link #onLoopEnd}).
	 */
	#onRefusalRow(message: AgentMessage): void {
		if (message.role !== "assistant" || message.errorDispatchRefused !== true) return;
		const refusal = this.#run?.refusal?.id;
		if (refusal !== undefined) this.#refusalRows.set(message, refusal);
		else this.#unboundRow = message;
	}

	/**
	 * A main-loop start ({@link #loopStream}): the first non-assistant stream pushing inside the call must be the one it
	 * returns, else the run fails as HARNESS.
	 */
	#openLoop<T extends object>(config: AgentLoopConfig, start: () => T): T {
		const opening: { stream: object | undefined } = { stream: undefined };
		// Every loop-config callback a readiness wait can hang on: a call-through that hands back the
		// callback's own result, so the loop awaits the same promise, recorded as pending until it settles.
		const callbacks = config as unknown as Record<string, unknown>;
		for (const [name, callback] of Object.entries(callbacks)) {
			if (typeof callback !== "function") continue;
			callbacks[name] = (...args: unknown[]) =>
				this.#track(name, (callback as (...values: unknown[]) => unknown).apply(config, args));
		}
		this.#loopOpening = opening;
		let stream: T;
		try {
			stream = start();
		} finally {
			this.#loopOpening = undefined;
		}
		if (opening.stream !== stream)
			this.#fail(
				"HARNESS",
				opening.stream === undefined
					? "the main loop's start pushed no event"
					: "the main loop's start pushed on a stream other than the one it returned",
			);
		this.#loopStream = stream;
		this.#loopConfig = config;
		return stream;
	}

	/**
	 * Every stream push: identifies a starting main loop's stream, and reports each input `message_start` that stream
	 * pushes as `input-emitted{run, ids, marks}`, the loop's own first emission, before its transport. Input the run
	 * already emitted is not reported again. Each id carries the product's own hold marks of its
	 * message at this push: `derived` and `giveBack` are the registered
	 * symbols the Agent tests (agent.ts 114, 121, 2395), `undeliveredQueued` the loop config's own predicate (agent.ts
	 * 3224, a pure read). The Agent's own loop always has that predicate: a push of it without one fails as HARNESS.
	 */
	#onPush(stream: object, event: unknown): void {
		const opening = this.#loopOpening;
		if (opening && opening.stream === undefined && !(stream instanceof AssistantMessageEventStream))
			opening.stream = stream;
		if (stream !== this.#loopStream || typeof event !== "object" || event === null) return;
		const pushed = event as AgentEvent;
		if (pushed.type !== "message_start") return;
		const message = pushed.message;
		if (message.role === "assistant" || message.role === "toolResult") return;
		if (!this.emissionOrder.includes("push")) this.emissionOrder.push("push");
		const run = this.#run;
		if (!run || run.ended) return;
		const ids = this.#markers([message]).filter(id => !run.emitted.has(id));
		if (ids.length === 0) return;
		for (const id of ids) run.emitted.set(id, run.requests.length);
		const undelivered = this.#loopConfig?.isUndeliveredQueuedMessage;
		if (!undelivered) {
			this.#fail("HARNESS", `the Agent's loop pushed ${ids.join(",")} with no isUndeliveredQueuedMessage predicate`);
			return;
		}
		const undeliveredQueued = undelivered(message);
		const marks = ids.map(id => ({
			id,
			derived: DERIVED_INPUT in message,
			giveBack: UNACCEPTED_RETURN in message,
			undeliveredQueued,
		}));
		if (marks.length !== ids.length || marks.some((mark, at) => mark.id !== ids[at])) {
			this.#fail(
				"HARNESS",
				`input marks [${marks.map(mark => mark.id).join(",")}] do not match ids [${ids.join(",")}]`,
			);
			return;
		}
		this.#apply({ type: "input-emitted", run: this.expected.run?.id ?? -1, ids, marks });
	}

	/**
	 * An input `message_end` the Agent emits for the open, claimed run: the loop's own emission at a request's send
	 * (agent-loop.ts 1885, 2803), the input the Agent held back and settles at the request's acceptance or its turn's
	 * end (`#settleInputEvents`, agent.ts 2366), and live steering a run kept before its `agent_end`. One settlement is
	 * one `input-settled` ({@link #inputBatch}), with its outcome read at its first event ({@link #settleOutcome}). The
	 * onset's own IRC flush during the run is no settlement: {@link #foldOnsetFlush}.
	 */
	#onInputEmitted(message: AgentMessage): void {
		if (message.role === "assistant" || message.role === "toolResult") return;
		const run = this.#run;
		if (!run || run.ended || !run.claimed) return;
		const ids = this.#markers([message]);
		if (ids.length === 0) return;
		if (this.#beginningDispose && ids.every(id => this.#sources.get(id) === "irc")) {
			for (const id of ids) this.#foldOnsetFlush(id);
			return;
		}
		const outcome = this.#settleOutcome(run);
		if (outcome === "refused" && !this.#attributeRefusal(run)) return;
		if (this.#inputBatch && this.#inputBatch.outcome !== outcome) this.#flushInputBatch();
		const batch = this.#inputBatch;
		if (batch) {
			batch.ids.push(...ids.filter(id => !batch.ids.includes(id)));
			return;
		}
		this.#inputBatch = { ids: [...ids], outcome };
		queueMicrotask(() => this.#flushInputBatch());
	}

	/**
	 * A settlement's outcome, as the Agent decides it: accepted from `#acceptInput` on the
	 * stack; for a held settlement (`#settleInputEvents`), aborted from `reset`, else refused when the Agent's refusal
	 * generation passed its value at the run's start, aborted when the Agent is aborting or the run's continuation
	 * signal is aborted, else ended. Input the loop emits itself, not held, had no settlement: it is recorded at once,
	 * `direct`.
	 */
	#settleOutcome(run: RunView): SettleOutcome {
		const frames = productFrames().filter(frame => frame.file === "agent.ts");
		if (frames.some(frame => frame.name === "#acceptInput")) return "accepted";
		if (!frames.some(frame => frame.name === "#settleInputEvents")) return "direct";
		if (frames.some(frame => frame.name === "reset")) return "aborted";
		if (this.agent.refusalGeneration > run.refusalGeneration) return "refused";
		return this.agent.isAborting || run.signal?.aborted ? "aborted" : "ended";
	}

	/**
	 * Reports the pending settlement: each id with its origin, the first request of the run whose model call named it.
	 * An id the loop emitted before a request of this run was written that no model call named
	 * fails the run as HARNESS.
	 */
	#flushInputBatch(): void {
		const batch = this.#inputBatch;
		if (!batch) return;
		this.#inputBatch = undefined;
		const run = this.#run;
		const origins = batch.ids.map(id => {
			const originRequest = run?.origins.get(id);
			return originRequest === undefined ? { id } : { id, originRequest };
		});
		const unbound = batch.ids.find(id => {
			const emittedAt = run?.emitted.get(id);
			return run !== undefined && emittedAt !== undefined && !run.origins.has(id) && run.requests.length > emittedAt;
		});
		if (unbound !== undefined) {
			this.#fail("HARNESS", `input ${unbound} emitted before a written request of its run is in no model call`);
			return;
		}
		if (run?.refusal) {
			// A `direct` settlement holds nothing: input the loop records after the refusal is withheld at the
			// run's end instead.
			if (batch.outcome === "direct") for (const id of batch.ids) run.directAfterRefusal.add(id);
			else {
				const refused = run.requests[run.refusal.request];
				for (const origin of origins) if (origin.originRequest === refused) run.heldBySettlement.add(origin.id);
			}
		}
		this.#apply({
			type: "input-settled",
			ids: batch.ids,
			outcome: batch.outcome,
			origins,
			...this.#bindCall(batch.ids),
		} as Event);
	}

	/**
	 * Opens a driven session call: with an operation kind, `driven-call-start`; the session call runs
	 * inside its store ({@link #drive}). A call can save `ids` before their provenance is reported (deliverIrcMessage,
	 * followUp or sendUserMessage on an idle session); the input's own Item is reported before it. A
	 * call refused after dispose's onset carries its `publicEntry` descriptor.
	 */
	#beginCall(ids: string[], kind?: CallKind, publicEntry?: PublicEntry): DrivenCall {
		const call: DrivenCall = { id: `q${this.#nextCall++}`, kind, open: true, ids, pending: new Set() };
		this.#drivenCalls.push(call);
		if (kind)
			this.#apply({
				type: "driven-call-start",
				call: call.id,
				kind,
				...(publicEntry ? { publicEntry } : {}),
			} as Event);
		return call;
	}

	/** Runs `work` inside driven call `call`'s store: every latch write it makes, at once or later, names that call. */
	#drive<T>(call: DrivenCall, work: () => T): T {
		return callScope.run(call, work);
	}

	/** The call returned: `driven-call-end`, which a call-tagged save no fold or emission named makes the model reject. */
	#endCall(call: DrivenCall): void {
		call.open = false;
		this.#drivenCalls.splice(this.#drivenCalls.indexOf(call), 1);
		this.#apply({ type: "driven-call-end", call: call.id });
	}

	/** The entry an input or control item of driven call `call` is reported with: it names its call. */
	#entryOf(call: DrivenCall | undefined, id: string): { call?: string } {
		if (!call) return {};
		call.entry ??= id;
		return { call: call.id };
	}

	/** The call whose call-tagged save of one of `ids` this fold or emission names, which binds that save. */
	#bindCall(ids: readonly string[]): { call?: string } {
		const call = this.#drivenCalls.find(candidate => ids.some(id => candidate.pending.has(id)));
		if (!call) return {};
		for (const id of ids) call.pending.delete(id);
		return { call: call.id };
	}

	/**
	 * The loop's own `agent_end`, the open run's settlement (agent-loop.ts 2889-2903 for an aborted run). A refusal the
	 * adapter did not fire is attributed first; a refused run reports its early ending and the batch its refusal
	 * withheld before it settles ({@link #settle}).
	 */
	#onLoopEnd(): void {
		this.progress++;
		this.#batchRequest = undefined;
		const run = this.#run;
		if (!run || run.ended) return;
		if (this.#failedEnds.length > 0) {
			const requests = this.#failedEnds.map(call => call.request).join(",");
			this.#fail("HARNESS", `failed request ${requests} ended its run with no error turn`);
			return;
		}
		this.#ensureClaimed();
		if (!this.#attributeRefusal(run)) return;
		const refusal = run.refusal;
		if (refusal) {
			// The refused request's own input: the terminal refusal holds it in place itself, or returns it held to its
			// queue, so no withhold names it and the explicit request that releases it carries it. So is input
			// the run's held settlement named after the refusal, which a claim-target refusal has with no request of its
			// own. Own input the loop recorded only after the refusal is not held in place: the
			// run's end withholds it. The settlement still pending is reported first: it names what it held.
			this.#flushInputBatch();
			const refused = run.requests[refusal.request];
			const own = new Set(
				this.events
					.find(
						(event): event is Extract<Event, { type: "model-call-start" }> =>
							event.type === "model-call-start" && event.id === refused,
					)
					?.ids.filter(id => !run.directAfterRefusal.has(id)),
			);
			for (const id of [...own, ...run.heldBySettlement])
				if (!this.#accepted.has(id) && !this.#liveDelivered.has(id)) this.#heldInPlace.add(id);
			const transcript = this.agent.state.messages;
			if (refusal.request === run.requests.length) {
				const ids = run.scope.filter(id => !this.#accepted.has(id));
				const recordedAfter = this.#markers(transcript.slice(run.transcriptAtRefusal ?? transcript.length));
				this.#apply({ type: "turn-end-before-permission", ids, outcome: "failed", recorded: recordedAfter });
			}
			const last = transcript.findLast(message => message.role === "assistant");
			if (last?.role === "assistant" && last.stopReason === "error" && last.errorDispatchRefused === true) {
				// The refused request also carried records withheld in place since an earlier refusal: they stay withheld
				// under this one, ahead of what this run recorded.
				const recorded = this.#markers(transcript.slice(run.transcriptAtClaim));
				const refusedCall = this.#calls.findLast(call => call.request === run.requests.at(-1));
				const carried = (refusedCall?.payload ?? []).filter(
					id => this.#withholdEmitted.has(id) && !recorded.includes(id),
				);
				const withheld = [...carried, ...recorded.filter(id => !own.has(id))].filter(
					id => !this.#accepted.has(id) && !this.#liveDelivered.has(id) && !run.heldBySettlement.has(id),
				);
				if (withheld.length > 0) {
					for (const id of withheld) this.#withholdEmitted.add(id);
					this.#apply({ type: "refused-batch-withhold", ids: withheld });
				}
			}
		}
		this.#settle(run);
	}

	/**
	 * A refusal the adapter did not fire, attributed once: only the session's cost-cap hook may refuse on its own, with
	 * no callback the adapter sees. It is reported where the Agent shows it: a settlement it refused, else the loop's
	 * `agent_end`.
	 */
	#attributeRefusal(run: RunView): boolean {
		const generation = this.agent.refusalGeneration;
		if (generation <= this.#lastGeneration) return true;
		const costCap = this.session.costCapRefusal;
		if (costCap === undefined || costCap === this.#lastCostCapRefusal || this.#armed !== "cost-cap") {
			this.#fail("SEAM", `unattributed refusal: refusal generation ${this.#lastGeneration} -> ${generation}`);
			return false;
		}
		this.#armed = undefined;
		this.#lastCostCapRefusal = costCap;
		cfgSessionMaxCost.override(this.session.settings, 1_000_000);
		this.#refusals++;
		this.#lastGeneration = generation;
		this.#recordRefusal("cost-cap", true);
		const row = this.#unboundRow;
		if (row && run.refusal) this.#refusalRows.set(row, run.refusal.id);
		run.transcriptAtRefusal = run.transcriptSeen;
		return true;
	}

	/**
	 * Settles `view` once: a run claimed when an abort came ends with `abort`, any other claimed run with `run-end`
	 * (refused or not), and a continue run that claimed nothing ends its continuation. Retries its failed turns scheduled
	 * follow. The prompt's own settling settles a run whose loop a reset left with no `agent_end` of its own.
	 */
	#settle(view: RunView): void {
		if (view.ended) return;
		view.ended = true;
		if (view.claimed || view.aborted) this.#settledRun = view;
		this.progress++;
		if (view.abortBarrier) this.#apply({ type: "abort", target: "run", cause: "session-abort" });
		else if (view.claimed) {
			// A turn that ended on its own ends the interrupt's suppression of background turns.
			if (!view.refusal && !view.aborted) this.#interruptInEffect = false;
			this.#apply(view.refusal ? { type: "run-end", outcome: "refused" } : { type: "run-end" });
		} else if (view.preparations.length > 0) {
			this.#apply({ type: "continuation-end", id: view.continuation });
		}
		const retries = this.#retriesHeld;
		this.#retriesHeld = [];
		for (const { key, preserveFailedTurn } of retries) {
			const record = this.#outputs.get(key);
			if (record === undefined) this.#fail("SEAM", `auto_retry_start for a failed reply with no record (${key})`);
			else this.#apply({ type: "retry-scheduled", record, preserveFailedTurn });
		}
	}

	async #settleRun(run: Promise<void>, view: RunView): Promise<void> {
		try {
			await run;
		} finally {
			this.#settle(view);
			// Armed `late`: the transport's refusal callback of a request whose run has ended, which the run's record
			// no longer accepts (`owner.canStart()`, agent-loop.ts:1530-1537).
			const late = this.#lateRefusal;
			this.#lateRefusal = undefined;
			if (late) this.#refuse("dispatch", late);
		}
	}

	/**
	 * A `session.abort` call, the session's own included: `abort-requested` at the call, whose synchronous part cancels
	 * setup and bumps the prompt generation (agent-session.ts 17606-17643), with `userInterrupt` from the reason passed
	 * (`isInterruptReason`, 17848) and the other inputs of the abort's latch condition, read just before the real
	 * abort: the session and Agent streaming flags, deliverable queued work and a paused run (17855, 17859).
	 * It names the driven call it runs in. An interrupt also extracts the input that `clearQueue({forInterrupt})`
	 * marked. The open run settles later, at its loop's `agent_end` ({@link #onLoopEnd}), naming the call open now;
	 * `abort-completed` follows the call's resolution.
	 */
	#onAbortCall(options: { reason?: string; preserveCompaction?: boolean } | undefined): void {
		this.progress++;
		const session = this.session;
		const inputs = {
			userInterrupt: isInterruptReason(options?.reason),
			sessionStreaming: session.isStreaming,
			agentStreaming: this.agent.state.isStreaming,
			queuedWork: this.agent.hasDeliverableQueuedMessages(),
			pausedRun: session.isRunActive && !session.isStreaming,
		};
		const call = callScope.getStore();
		this.#cancels++;
		const userInterrupt = inputs.userInterrupt;
		const run = this.#run;
		if (run && !run.ended && !run.aborted) {
			run.aborted = true;
			run.abortBarrier = run.claimed;
			run.abortedCall = this.#calls.findLast(
				candidate => !candidate.ended && run.requests.includes(candidate.request),
			)?.request;
		}
		this.#apply({
			type: "abort-requested",
			target: "run",
			cause: "session-abort",
			...(options?.preserveCompaction ? { preserveCompaction: true } : {}),
			...inputs,
			...(call?.kind ? { call: call.id } : {}),
		});
		if (userInterrupt) this.#interruptInEffect = true;
		this.#dropHidden();
	}

	/**
	 * The synchronous part of `session.abort` ran: its latch assignment (17857) comes before the extraction of the input
	 * an editor-restoring interrupt withdrew (17866), which an interrupt reports here.
	 */
	#afterAbortCall(options: { reason?: string } | undefined): void {
		if (isInterruptReason(options?.reason))
			this.#apply({ type: "queue-operation", call: { type: "extract-interrupt", userInterrupt: true } });
	}

	/**
	 * A journal commit (`SessionManager.onEntryAppended`, notified by `#recordEntry`, session-manager.ts 2821-2841).
	 * Every appended entry is first `entry-appended{entry, parent, leaf, row, binding}` (`leaf`: the session's leaf read
	 * right after the append, which a side usage puts back): its row
	 * read back through `getEntry`, and its logical binding, an item or output record, null for a background row, or
	 * pending its entry tag ({@link #resolveBindings}). A moved record's save carries `movedInput` and the request whose
	 * acceptance queued it; an atomic batch's deferred notification is out of the domain.
	 * Then a saved entry whose message is a tracked record is `record-saved{id, leaf}`, `leaf` being the record of the
	 * nearest bound entry above it, or null at the root or a reset boundary, with the journal entry (`entry`) and the
	 * entry its leaf was read from (`leafEntry`, null with a null leaf). A side operation's own output is reported here
	 * too, before the publication that makes it a record, with the operation and its driven call. Also reported: a
	 * terminal refusal's row, a fresh diagnostic output naming its refusal; an aborted or failed
	 * turn saved while the session is disconnected, described in `record`; and the save of input with no provenance
	 * yet, tagged with the driven call in flight that delivered it ({@link #drivenCalls}), else unattributed.
	 */
	#onEntryAppended(entry: SessionEntry, leaf: string | null): void {
		this.progress++;
		// Rows the session tagged since are bound first: their bindings name this save's leaf.
		this.#resolveBindings();
		// The emission batch the session's message handling started is reported first: it is the save's provenance.
		this.#flushInputBatch();
		const frames = productFrames();
		if (frames.some(frame => frame.name === "#notifyDurableEntries")) {
			this.#fail(
				"HARNESS",
				`entry ${entry.id} notified from an atomic batch, outside the domain: ${chainOf(frames)}`,
			);
			return;
		}
		const moved = this.#movedSource(entry, frames);
		if (moved === undefined) return;
		// A save the restoration makes names the acceptance it restores for.
		const restoring = frames.some(frame => frame.name === RESTORATION);
		const restoredFor = restoring ? acceptScope.getStore() : undefined;
		if (restoring && restoredFor === undefined) {
			this.#fail("HARNESS", `entry ${entry.id} saved by a restoration outside its acceptance's store`);
			return;
		}
		const restored = restoredFor !== undefined ? { restoredFor } : {};
		const sessionManager = this.session.sessionManager;
		const row = branchRow(sessionManager.getEntry(entry.id) ?? entry);
		if (!row) {
			this.#fail("HARNESS", `appended entry ${entry.id} of type ${entry.type} has no journal row`);
			return;
		}
		const journal = this.#journalOf(entry);
		const op = this.#sideOp;
		const saved = entry.type === "message" ? entry.message : undefined;
		// A custom message row is named by its own marker only: its notices bind through their entry tag.
		const [message] = entry.type === "custom_message" ? [] : this.#entryMessages([entry]);
		const markers = entry.type === "custom_message" ? markersIn(entry.content) : [];
		const record =
			entry.type === "custom_message"
				? markers.length === 1
					? markers[0]
					: undefined
				: message === undefined
					? undefined
					: this.#recordOf(message);
		let save: Extract<Event, { type: "record-saved" }> | undefined;
		let binding: Binding;
		if (entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE) binding = null;
		else if (saved?.role === "assistant" && record === undefined) {
			save = this.#terminalSave(saved, journal);
			if (!save) {
				if (!this.failure) this.#fail("HARNESS", `assistant entry ${entry.id} names no record`);
				return;
			}
			binding = { kind: "output", id: save.id };
		} else if (saved?.role === "toolResult" && record === undefined && !this.#connected) {
			save = this.#toolResultSave(saved, journal);
			if (!save) return;
			binding = { kind: "output", id: save.id };
		} else {
			const id = op && (entry.type === "compaction" || entry.type === "branch_summary") ? op.summary : record;
			if (id !== undefined) {
				save = { type: "record-saved", id, ...journal };
				binding = { kind: this.#isItem(id) ? "item" : "output", id };
			} else {
				const unbound = this.#unrecordedBinding(entry);
				if (unbound === undefined) return;
				binding = unbound;
			}
		}
		const usage = entry.type === "model_usage" ? this.#usageBinding(entry.id) : undefined;
		if (entry.type === "model_usage" && usage === undefined) return;
		this.#entryBindings.set(entry.id, binding);
		if (entry.type === "message" && binding && binding !== "pending")
			this.#checkPersistenceKey(entry.message, binding.id, "save");
		this.#apply({
			type: "entry-appended",
			entry: entry.id,
			parent: entry.parentId,
			leaf,
			row,
			binding: binding && typeof binding === "object" ? { ...binding } : binding,
			...moved,
			...restored,
			...usage,
		} as Event);
		if (binding === "pending") {
			this.#pendingBindings.push({ entry: entry.id, journal, ...restored });
			return;
		}
		if (restoredFor !== undefined && binding) this.#restorationSaves.push(binding.id);
		if (entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE) {
			this.#onRefusalReportStarted(entry.data as ProviderRefusalData);
			return;
		}
		if (!save) return;
		const compaction = op?.kind === "compact" || op?.kind === "snapcompact" || op?.kind === "handoff";
		if (op && compaction && entry.type === "compaction" && !this.#onCompactionSaved(op, entry, this.#pathTo(entry)))
			return;
		this.#applySave({ ...save, ...moved, ...restored } as Extract<Event, { type: "record-saved" }>);
	}

	/** `entry` and the entries above it up to the root or the nearest reset boundary, root first. */
	#pathTo(entry: SessionEntry): SessionEntry[] {
		const sessionManager = this.session.sessionManager;
		const path = [entry];
		for (let parent = entry.parentId; parent;) {
			const above = sessionManager.getEntry(parent);
			if (!above || above.type === "reset_boundary") break;
			path.unshift(above);
			parent = above.parentId;
		}
		return path;
	}

	/**
	 * A moved record's save names exactly one source: the acceptance path, `acceptRequest`, the
	 * request whose input-sent handler queued it; or the never-accepted ending path, `endRequest`, with
	 * `#persistMessageEnd` calling `#recordMovedInput` (agent-session.ts 6503-6511): the run's one request in flight,
	 * whose terminal reply's save is running. Neither, both, or not exactly one request in flight fails the run as
	 * HARNESS. Any other save names none.
	 */
	#movedSource(
		entry: SessionEntry,
		frames: readonly Frame[],
	): { movedInput?: true; acceptRequest?: string; endRequest?: string } | undefined {
		const at = frames.findIndex(frame => frame.name === "#recordMovedInput" && frame.file === "agent-session.ts");
		if (at < 0) return {};
		const acceptRequest = acceptScope.getStore();
		const ending = frames[at + 1]?.name === "#persistMessageEnd";
		if (ending === (acceptRequest !== undefined)) {
			this.#fail(
				"HARNESS",
				`moved record entry ${entry.id} names ${ending ? "both an accepted and an ending request" : "no accepted or ending request"}: ${chainOf(frames)}`,
			);
			return undefined;
		}
		if (acceptRequest !== undefined) {
			return { movedInput: true, acceptRequest };
		}
		const run = this.#run;
		const inFlight = run ? this.#calls.filter(call => run.requests.includes(call.request) && !call.taken) : [];
		if (inFlight.length !== 1) {
			this.#fail("HARNESS", `moved record entry ${entry.id} ends ${inFlight.length} requests in flight, not one`);
			return undefined;
		}
		return { movedInput: true, endRequest: inFlight[0]!.request };
	}

	/**
	 * A save's journal position: the nearest entry above it with a reported item or output binding, its leaf, or none
	 * at the root or a reset boundary.
	 */
	#journalOf(entry: SessionEntry): Journal {
		const sessionManager = this.session.sessionManager;
		for (let parent = entry.parentId; parent;) {
			const above = sessionManager.getEntry(parent);
			if (!above || above.type === "reset_boundary") break;
			const binding = this.#entryBindings.get(above.id);
			if (binding && typeof binding === "object") return { entry: entry.id, leaf: binding.id, leafEntry: above.id };
			parent = above.parentId;
		}
		return { entry: entry.id, leaf: null, leafEntry: null };
	}

	/** The record a journal message stands for: its one item (a reload keeps its record ID) or its reported output. */
	#recordOf(message: { role: string }): string | undefined {
		const ids = this.#itemsOf([message])[0]!;
		return ids.length === 1 ? ids[0] : ids.length === 0 ? this.#outputOf(message) : undefined;
	}

	/** Whether `id` is an item the adapter entered (not an output record it reported). */
	#isItem(id: string): boolean {
		return !this.#outputIds.has(id) && this.expected.items.some(item => item.id === id || item.recordId === id);
	}

	/**
	 * The binding of a row that names no record: pending for unmarked input the session tags with its entry after the
	 * append (derived and producer notices), null for a reset boundary, a bookkeeping row or a custom
	 * type on the background list. Any other unbound row fails the run as HARNESS.
	 */
	#unrecordedBinding(entry: SessionEntry): Binding | undefined {
		if (entry.type === "reset_boundary" || Object.hasOwn(BOOKKEEPING_ENTRY_TYPES, entry.type)) return null;
		const customType = entry.type === "custom" || entry.type === "custom_message" ? entry.customType : undefined;
		if (customType !== undefined && BACKGROUND_CUSTOM_TYPES.has(customType)) return null;
		if (
			entry.type === "custom_message" &&
			(derivedKinds.has(customType!) || customType!.endsWith("-notice") || boundaryProducers[customType!])
		)
			return "pending";
		this.#fail(
			"HARNESS",
			`appended ${entry.type}${customType ? ` ${customType}` : ""} entry ${entry.id} names no record and is no background row`,
		);
		return undefined;
	}

	/**
	 * The side request a `model_usage` row journals, with its operation and that operation's driven call: the row names
	 * no request (session-entries.ts 276-300), and the session journals a
	 * request's usage right after it reads that request's settled stream, so the row binds to the most recently settled
	 * request of an open side operation that no row named yet. A compaction's or handoff's call is silent (no
	 * driven-call-start); its requests and its open are reported later ({@link #deferred}). No such request, or one in
	 * each of two open operations, fails the run as HARNESS.
	 */
	#usageBinding(entry: string): { usageRequest: string; usageSideId: string; usageCall?: string } | undefined {
		const open = [this.#sideOp, this.#heldOp].filter((op): op is SideOp => op !== undefined && op.settled.length > 0);
		const [op] = open;
		if (open.length !== 1 || !op) {
			this.#fail(
				"HARNESS",
				open.length === 0
					? `model_usage entry ${entry} follows no settled side request`
					: `model_usage entry ${entry} could journal a request of ${open.map(each => each.id).join(" or ")}`,
			);
			return undefined;
		}
		return {
			usageRequest: op.settled.pop()!,
			usageSideId: op.id,
			...(op.call ? { usageCall: op.call.id } : {}),
		};
	}

	/**
	 * Applies a record save: a side operation's own output names the operation and its call; a save of an item with
	 * no provenance yet (its acceptance or recording, a fold or an input emission) binds to the driven call that
	 * delivered it.
	 */
	#applySave(event: Extract<Event, { type: "record-saved" }>): void {
		const op = this.#sideOp;
		if (op?.call && (event.id === op.summary || event.id === op.entry)) {
			this.#apply({ ...event, sideId: op.id, call: op.call.id });
			return;
		}
		const item = this.expected.items.find(candidate => candidate.recordId === event.id || candidate.id === event.id);
		const conversation = this.expected.conversation;
		if (
			event.record === undefined &&
			item !== undefined &&
			!item.recorded &&
			!conversation.folded?.some(fold => fold.id === item.id) &&
			!conversation.inputEmissions?.some(emission => emission.id === item.id)
		) {
			const call = this.#drivenCalls.find(candidate => candidate.ids.includes(item.id));
			if (!call) {
				this.#fail("HARNESS", `unattributed save of ${event.id}`);
				return;
			}
			call.pending.add(item.id);
			this.#apply({ ...event, call: call.id });
			return;
		}
		this.#apply(event);
	}

	/**
	 * Binds each appended row still pending to the live object the session tagged with its entry (`markSessionEntry`,
	 * right after the append returns): `entry-bound`, then its save, right before the next event, at
	 * the run's end and at the test's end. A row no single tagged object names fails the run as HARNESS.
	 */
	#resolveBindings(): void {
		if (this.#resolving) return;
		this.#resolving = true;
		try {
			while (this.#pendingBindings.length > 0 && !this.failure) {
				const pending = this.#pendingBindings.shift()!;
				const tagged = this.#unmarked.filter(
					candidate => sessionEntryIdOf(candidate.message as AgentMessage) === pending.entry,
				);
				if (tagged.length !== 1) {
					this.#fail("HARNESS", `pending entry ${pending.entry} has ${tagged.length} tagged live objects`);
					return;
				}
				const binding = { kind: "item" as const, id: tagged[0]!.id };
				this.#entryBindings.set(pending.entry, binding);
				this.#apply({ type: "entry-bound", entry: pending.entry, binding });
				if (pending.restoredFor !== undefined) this.#restorationSaves.push(binding.id);
				const restored = pending.restoredFor !== undefined ? { restoredFor: pending.restoredFor } : {};
				this.#applySave({ type: "record-saved", id: binding.id, ...pending.journal, ...restored } as Extract<
					Event,
					{ type: "record-saved" }
				>);
			}
		} finally {
			this.#resolving = false;
		}
	}

	/**
	 * The save of an assistant turn with no reported record: a terminal refusal's row (its `message_end` named the
	 * refusal, {@link #onRefusalRow}), with its content flags as the message has them (its one text part is empty: text,
	 * not meaningful), or a turn an abort ended while the session was disconnected, whose `message_end` the session
	 * never forwarded ({@link #abortedReplyRequest} names the request it answers).
	 */
	#terminalSave(message: AssistantMessage, journal: Journal): Extract<Event, { type: "record-saved" }> | undefined {
		const refusal = this.#refusalRows.get(message);
		const outcome = message.stopReason;
		const disconnected = !this.#connected && (outcome === "aborted" || outcome === "error" || outcome === "length");
		if (refusal === undefined && !disconnected) {
			if (message.errorDispatchRefused === true) this.#fail("SEAM", "refusal row of no reported refusal");
			return undefined;
		}
		const key = sessionMessagePersistenceKey(message);
		if (key === undefined || this.#outputs.has(key)) {
			this.#fail("HARNESS", `saved terminal turn with no saved key of its own: ${key}`);
			return undefined;
		}
		const id = this.#newOutput("a", key);
		if (refusal !== undefined)
			return {
				type: "record-saved",
				id,
				...journal,
				record: {
					kind: "refusal-row",
					refusal,
					leaf: journal.leaf,
					...contentFlags(message),
				},
			};
		const request = this.#abortedReplyRequest(message, outcome);
		if (request === null) return undefined;
		const toolCalls = message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
		if (request !== undefined) for (const call of toolCalls) this.#toolCalls.set(call, request);
		return {
			type: "record-saved",
			id,
			...journal,
			record: this.#terminalRecord(message, id, outcome as TerminalOutcome, request, toolCalls),
		};
	}

	/**
	 * The request a reply an abort ended while disconnected answers. The loop's aborted reply is a copy of the streamed
	 * partial (agent-loop.ts 3517-3518, 3541, 3547): a stamped call's copy names it by its response ID. An unstamped copy
	 * answers the one main call this disconnect's abort ended: the Agent runs one loop at a time (agent.ts 2748-2750,
	 * 2816-2818, 2903-2908) and its abort builds one reply from that loop's one partial (agent-loop.ts 2893-2914). Its
	 * call must have started (the provider pushed `start`); with no partial the loop builds a reply with no content and no
	 * ID (3516-3534), which answers none. Any other save matches no call: HARNESS, `null`.
	 */
	#abortedReplyRequest(message: AssistantMessage, outcome: string): string | undefined | null {
		if (message.responseId !== undefined) {
			const call = this.#calls.find(candidate => candidate.responseId === message.responseId);
			if (call) return call.request;
			this.#fail("HARNESS", `saved ${outcome} reply ${message.responseId} matches no provider call`);
			return null;
		}
		const aborted = this.#calls.filter(call => call.disconnectAbort === this.#disconnects);
		if (aborted.length > 1) {
			this.#fail(
				"HARNESS",
				`saved ${outcome} reply with no response id: ${aborted.length} calls aborted in one disconnect`,
			);
			return null;
		}
		const call = aborted[0];
		if (call?.started && call.responseId === undefined) return call.request;
		if (message.content.length === 0 && !call?.started) return undefined;
		this.#fail("HARNESS", `saved ${outcome} reply with no response id matches no unstamped aborted call`);
		return null;
	}

	/**
	 * The save of a tool result no `tool-record` named: the result an abort gives a call of the turn it cut short while
	 * the session was disconnected, which the session records as its `message_end` would (agent-session.ts 6415-6463).
	 * It answers the request of the saved reply whose call it pairs with.
	 */
	#toolResultSave(
		message: Extract<AgentMessage, { role: "toolResult" }>,
		journal: Journal,
	): Extract<Event, { type: "record-saved" }> | undefined {
		const request = this.#toolCalls.get(message.toolCallId);
		const key = `tool:${message.toolCallId}`;
		if (request === undefined || this.#outputs.has(key)) {
			this.#fail("HARNESS", `saved tool result ${message.toolCallId} pairs with no saved reply's call`);
			return undefined;
		}
		const id = this.#newOutput("u", key);
		const record = {
			id,
			role: "toolResult",
			request,
			toolCall: message.toolCallId,
			nonblankText: message.content.some(part => part.type === "text" && part.text.trim() !== ""),
		};
		// The model's `SavedToolResult` description (saved-record.ts).
		return { type: "record-saved", id, ...journal, record } as unknown as Extract<Event, { type: "record-saved" }>;
	}

	/**
	 * A classifier refusal's custom entry: the session's journal tail now writes the refusal report (agent-session.ts
	 * `#saveRefusalReport`: mkdir, Bun.write, rename) and holds every save queued behind it until the write ends. The file
	 * is named as the session names it, in the directory the session reads in the same synchronous step. The scripted
	 * refusal carries no provider request ID, so no private SSE log follows the report. A report whose write a row holds
	 * ({@link holdNextReportWrite}) is that row's to observe: the quiet point does not wait for it.
	 */
	#onRefusalReportStarted(data: ProviderRefusalData): void {
		const dir = this.session.sessionManager.getArtifactsDir();
		if (!dir) return;
		if (this.#reportHold?.claimed === false) {
			this.#reportHold.claimed = true;
			return;
		}
		this.#refusalReports.push({
			file: join(dir, refusalReportFileName(data)),
			deadline: Date.now() + REFUSAL_REPORT_TIMEOUT_MS,
		});
	}

	/**
	 * Whether a refusal report is still being written. The write is real I/O, which advances no progress the
	 * quiescence hops can count, so without this the at-rest checks would run ahead of the saves queued behind it. A
	 * report missing past the session's own bound for the write fails the run as HARNESS.
	 */
	#refusalReportsPending(): boolean {
		const pending = this.#refusalReports.filter(report => !fs.existsSync(report.file));
		this.#refusalReports.splice(0, this.#refusalReports.length, ...pending);
		const late = pending.find(report => Date.now() > report.deadline);
		if (!late) return pending.length > 0;
		this.#refusalReports.length = 0;
		this.#fail("HARNESS", `refusal report ${late.file} not written within ${REFUSAL_REPORT_TIMEOUT_MS} ms`);
		return false;
	}

	/** Reports the queue-drain pause's return to depth 0 once, at the first of its two seams. */
	#drainFall(): void {
		if (!this.#drainFallPending) return;
		this.#drainFallPending = false;
		this.#apply({ type: "wake-gate", gate: "drainPaused", value: false });
	}

	/**
	 * The session scheduled an automatic retry of a failed reply (`auto_retry_start`, turn-recovery.ts): `retry-scheduled`
	 * with the record of the latest errored reply of the event's error ID and the event's own `preserveFailedTurn`. It
	 * waits for the failed run's settlement when that run has not settled yet ({@link #retriesHeld}).
	 */
	#onRetryStart(errorId: number | undefined, preserveFailedTurn: boolean): void {
		this.progress++;
		const run = this.#run;
		const pending =
			run && !run.ended
				? run.terminal.findLast(turn => turn.outcome === "error" && turn.message.errorId === errorId)
				: undefined;
		if (pending) {
			this.#retriesHeld.push({ key: pending.key, preserveFailedTurn });
			return;
		}
		const failed = this.#failedReplies.findLast(reply => reply.errorId === errorId);
		if (!failed) {
			this.#fail("SEAM", `auto_retry_start with no reported errored reply of error ID ${errorId}`);
			return;
		}
		this.#apply({ type: "retry-scheduled", record: failed.id, preserveFailedTurn });
	}

	/**
	 * A retry saga's end (`auto_retry_end`): each earlier failed reply its completion marked recovered or superseded
	 * (turn-recovery.ts `#markPendingRetryErrors`, which writes the marks before the event) is `retry-recovered` with its
	 * record, found by the saved key the update names, or by its entry's message.
	 */
	#onRetryEnd(updates: readonly RetryErrorUpdate[]): void {
		this.progress++;
		for (const update of updates) {
			const entry = this.session.sessionManager.getEntry(update.entryId);
			const key =
				update.persistenceKey ??
				(entry?.type === "message" ? sessionMessagePersistenceKey(entry.message) : undefined);
			const record = key === undefined ? undefined : this.#outputs.get(key);
			if (record === undefined) {
				this.#fail("SEAM", `retry recovery of entry ${update.entryId} with no reported record`);
				return;
			}
			this.#apply({ type: "retry-recovered", record, status: update.retryRecovery.status });
		}
	}

	// ---- moves -------------------------------------------------------------------------------------------------

	/** Performs one move through the public API, then waits until the session stops making progress. */
	async perform(move: Move): Promise<void> {
		this.moves.push(move);
		this.#note(`move ${moveLabel(move)}`);
		// A queue edit or abort landing between a pass and its handoff may take input out of that request.
		const queuedBefore =
			this.#pass && (move.type === "queue" || move.type === "abort") ? this.#queuedMarkers() : undefined;
		// Dequeued input a queue edit takes back before its request is written: a written request's input stays (the
		// Agent keeps it with its run), so what leaves the undelivered list was unwritten.
		const run = move.type === "queue" && this.runActive ? this.#run : undefined;
		const undeliveredBefore = run ? this.#markers(this.agent.peekUndeliveredQueuedMessages()) : [];
		switch (move.type) {
			case "enter":
				this.#enter(move.route);
				break;
			case "control":
				this.#control(move.route);
				break;
			case "arm":
				this.#arm(move.source);
				break;
			case "answer":
				await this.#answer(move.outcome);
				break;
			case "abort":
				this.#background("abort", this.session.abort());
				break;
			case "queue":
				this.#queueOp(move.op);
				break;
			case "stop-hook":
				this.#stopHookArmed = true;
				break;
			case "reset":
				await this.#reset(move.kind);
				break;
			case "side":
				await this.#sideCall(move.kind);
				break;
			case "produce":
				this.#produce(move.producer);
				break;
			case "pass":
				if (move.op === "park") this.#parkNext = true;
				else if (this.#parkedPass) this.#parkedPass();
				else this.#fail("HARNESS", "pass release with no parked pass");
				break;
			case "append":
				this.#appendExtensionEntry();
				break;
			case "dispose":
				this.#startDispose();
				break;
		}
		if (run && !run.ended) {
			const left = new Set(this.#markers(this.agent.peekUndeliveredQueuedMessages()));
			run.withdrawn.push(...undeliveredBefore.filter(id => !left.has(id)));
		}
		if (queuedBefore) {
			const left = new Set(this.#queuedMarkers());
			for (const id of queuedBefore) if (!left.has(id)) this.#withdrawnSincePass.add(id);
		}
		await this.quiesce();
		await this.#fireDeferred();
	}

	#newItem(): string {
		return `i${String(this.#nextItem++).padStart(2, "0")}`;
	}

	// ---- dispose -------------------------------------------------------------------------------------------------

	/**
	 * The dispose move: `session.dispose()` as a background driven call of kind `dispose`. The onset and the seal come
	 * through the `beginDispose` and `seal` call-throughs; a fulfilled promise
	 * is the final release, the call's `driven-call-end`; a rejection fails the order as DRIVEN-REJECTION.
	 */
	#startDispose(): void {
		const sessionManager = this.session.sessionManager;
		const call = this.#beginCall([], "dispose");
		const state: DisposeState = {
			call,
			work: Promise.resolve(),
			settled: false,
			leaf: sessionManager.getLeafId(),
			lastRequest: this.#lastRequestEntry(),
			sessionId: sessionManager.getSessionId(),
		};
		this.#dispose = state;
		state.work = this.#drive(call, () => this.session.dispose()).then(
			() => {
				state.settled = true;
				this.progress++;
				if (state.sealed === undefined)
					this.#fail("OBSERVATION", "dispose() fulfilled with no writer seal observed");
				else this.#endCall(call);
			},
			(error: unknown) => {
				state.settled = true;
				this.progress++;
				this.#fail(
					"DRIVEN-REJECTION",
					`dispose() rejected: ${error instanceof Error ? error.message : String(error)}`,
				);
			},
		);
	}

	/**
	 * The onset ran (`dispose-begun`): a setup it cancels counts as cancelled ({@link #dropPhase}), a refusal report
	 * still being written is abandoned, since `#refusalReportAbort` stops its write (agent-session.ts 10050),
	 * and a branch summary in flight is aborted (10076) unless the adapter aborted it first.
	 */
	#onDisposeBegun(): void {
		const state = this.#dispose!;
		state.begun = performance.now();
		state.firstEvent = this.events.length;
		this.#cancels++;
		this.#refusalReports.length = 0;
		if (this.#sideOp?.kind === "branch-summary") this.#sideOp.summaryAbort ??= "disposed";
		this.#apply({ type: "dispose-begun", call: state.call.id } as unknown as Event);
	}

	/**
	 * The writer seal (`dispose-sealed`). A dispose that took the product's whole drain bound from its onset fails the
	 * order in its own class, with the pending set at the seal and the last save before it.
	 */
	#onDisposeSealed(): void {
		const state = this.#dispose!;
		state.sealed = performance.now();
		const drain = state.sealed - (state.begun ?? state.sealed);
		if (drain >= DRAIN_BOUND_MS)
			this.#fail(
				"DRAIN-DEADLINE",
				`onset-to-seal ${drain.toFixed(0)} ms reached the ${DRAIN_BOUND_MS} ms bound (agent-session.ts 828); pending at the seal ${this.#readinessSnapshot(this.#readinessState(false))}; last save ${this.#lastSave(state.firstEvent ?? 0)}`,
			);
		this.#apply({ type: "dispose-sealed", call: state.call.id } as unknown as Event);
	}

	/** The last `entry-appended` or `record-saved` applied from event `from` on, or `none`. */
	#lastSave(from: number): string {
		const save = this.events
			.slice(from)
			.findLast(event => event.type === "entry-appended" || event.type === "record-saved");
		return save ? JSON.stringify(save) : "none";
	}

	/** Dispose's onset ran and its seal has not: the drain, in which its own Agent abort ends a started call. */
	#draining(): boolean {
		const state = this.#dispose;
		return state?.begun !== undefined && state.sealed === undefined;
	}

	/** The dispose call has not settled and no row's pause holds it ({@link ReadinessState.disposing}). */
	#disposing(): boolean {
		const state = this.#dispose;
		if (!state || state.settled) return false;
		const pause = this.#disposePause;
		return !pause?.reached || pause.released;
	}

	/**
	 * The label every failure of an order whose dispose began carries, outside its signature: its
	 * onset-to-seal time against the product's drain bound.
	 */
	#drainLabel(): string | undefined {
		const state = this.#dispose;
		if (state?.begun === undefined || this.failure?.class === "DRAIN-DEADLINE") return undefined;
		return state.sealed === undefined
			? `DRAIN DEADLINE not sealed, ${(performance.now() - state.begun).toFixed(0)} ms since the onset, of the ${DRAIN_BOUND_MS} ms bound (agent-session.ts 828)`
			: `DRAIN DEADLINE onset-to-seal ${(state.sealed - state.begun).toFixed(0)} ms of the ${DRAIN_BOUND_MS} ms bound (agent-session.ts 828)`;
	}

	/**
	 * Control seam (rows N1a, N1d): the dispose move and an `enter` move in one synchronous step, with no quiet point
	 * between them: the entry comes right after the onset that `dispose()` ran in that step.
	 */
	async disposeWith(route: EntryRoute): Promise<void> {
		const next: Move = { type: "enter", route };
		this.moves.push({ type: "dispose" }, next);
		this.#note(`move dispose, then ${moveLabel(next)} in the same step`);
		this.#startDispose();
		this.#enter(route);
		await this.quiesce();
	}

	/**
	 * Control seam: a custom prompt that owns a follow-up
	 * (`promptCustomMessage` with `PromptOptions.followUps`), entered as `enter followUps` enters a person prompt. No move
	 * makes it, so the generator's orders and counts stay as they are.
	 */
	async enterCustomWithFollowUps(): Promise<void> {
		this.#note("enter custom with follow-ups");
		const id = this.#newItem();
		const followUp = this.#newItem();
		const text = `Custom prompt ${marker(id)}`;
		const followUpText = `Person follow-up ${marker(followUp)}`;
		this.#texts.set(id, text);
		this.#texts.set(followUp, followUpText);
		this.#paths.set(id, "direct");
		this.#paths.set(followUp, "queued");
		const work = this.#personPrompt(id, text, true, { id: followUp, text: followUpText });
		this.#background(
			"custom prompt with follow-ups",
			work.finally(() => this.#paths.delete(id)),
			[id, followUp],
		);
		await this.quiesce();
	}

	/** The follow-up items the session handed back with prompt `id` when it dropped that prompt. */
	handedBackFollowUps(id: string): readonly string[] | undefined {
		return this.#drops.get(id)?.followUps;
	}

	/**
	 * Control seam: the test extension's `session_shutdown` handler holds the next dispose
	 * after its onset (agent-session.ts 10283), before its setup abort and its Agent abort (10297-10298), until `release`,
	 * which then waits for the dispose to settle. Only the rows that arm it register the handler. The runner bounds the
	 * handler (`SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS`, runner.ts 204-215) and then goes on without it, so a
	 * `session_shutdown` emit that returns while the row still holds the pause fails the row as HARNESS: dispose went on
	 * past a pause the row counts as held.
	 */
	armDisposePause(): { reached: Promise<void>; release: () => Promise<void> } {
		const pause: DisposePause = { gate: Promise.withResolvers<void>(), reached: false, released: false };
		const reached = Promise.withResolvers<void>();
		this.#disposePause = pause;
		if (!this.#extension) this.#fail("HARNESS", "the test extension's API was not captured");
		this.#extension?.on("session_shutdown", async () => {
			if (this.#dispose === undefined || pause.released) return;
			pause.reached = true;
			this.progress++;
			reached.resolve();
			await pause.gate.promise;
		});
		const runner = this.session.extensionRunner;
		if (!runner) this.#fail("HARNESS", "the session has no extension runner to emit session_shutdown");
		else {
			const emit = runner.emit.bind(runner);
			vi.spyOn(runner, "emit").mockImplementation(async event => {
				const result = await emit(event);
				if (event.type === "session_shutdown" && pause.reached && !pause.released)
					this.#fail(
						"HARNESS",
						"the runner ended the dispose pause's session_shutdown handler before the row released it (runner.ts 204-215)",
					);
				return result;
			});
		}
		return {
			reached: reached.promise,
			release: async () => {
				pause.released = true;
				pause.gate.resolve();
				await this.quiesce();
			},
		};
	}

	/**
	 * Control seam (rows N1c, N1e, N1f, N11e): one public call after dispose's onset that no move makes
	 * ({@link RefusedCall}), then the quiet point after it.
	 */
	async refuse(entry: RefusedCall): Promise<void> {
		this.#note(`refuse ${JSON.stringify(entry)}`);
		if (this.#dispose?.begun === undefined) this.#fail("HARNESS", `refused ${entry.api} before dispose's onset`);
		else this.#refuseCall(entry);
		await this.quiesce();
	}

	/** `entry`'s public call after dispose's onset, with its kind and descriptor ({@link #refusedCall}). */
	#refuseCall(entry: RefusedCall): void {
		const s = this.session;
		const n = `e${String(this.#nextRefused++).padStart(2, "0")}`;
		const text = `Refused input ${n}`;
		switch (entry.api) {
			case "prompt": {
				const prompt =
					entry.route === "keyword"
						? `Person prompt ultrathink ${n}`
						: entry.route === "long"
							? `Person prompt ${n}\n${LONG_TEXT}`
							: `Person prompt ${n}`;
				const followUps = entry.followUps ? [`Person follow-up ${n}`] : undefined;
				const throwOnDrop = entry.throwOnDrop === true ? { throwOnDrop: true } : {};
				this.#refusedCall(
					"prompt",
					{ api: "prompt", text: prompt, form: "user", ...throwOnDrop, ...(followUps ? { followUps } : {}) },
					() =>
						s.prompt(prompt, {
							...PERSON,
							...throwOnDrop,
							...(followUps ? { streamingBehavior: "followUp" as const, followUps } : {}),
						}),
				);
				return;
			}
			case "promptCustomMessage": {
				const custom = `Custom prompt ${n}`;
				const throwOnDrop = entry.throwOnDrop === true ? { throwOnDrop: true } : {};
				this.#refusedCall(
					"promptCustomMessage",
					{ api: "promptCustomMessage", text: custom, form: "custom", ...throwOnDrop },
					() =>
						s.promptCustomMessage(
							{ customType: CUSTOM_PROMPT, content: custom, display: true, attribution: "user" },
							{ ...PERSON, ...throwOnDrop },
						),
				);
				return;
			}
			case "sendUserMessage": {
				const send = entry.outside ? `Relayed text ${n}` : `Extension text ${n}`;
				const deliverAs = entry.deliverAs ? { deliverAs: entry.deliverAs } : {};
				this.#refusedCall("send", { api: "sendUserMessage", text: send, form: "user", ...deliverAs }, () =>
					s.sendUserMessage(send, { ...(entry.outside ? PERSON : {}), ...deliverAs }),
				);
				return;
			}
			case "sendCustomMessage": {
				const message = { customType: REFUSED_CUSTOM, content: `Custom message ${n}`, display: true };
				const options = {
					triggerTurn: entry.triggerTurn,
					...(entry.deliverAs ? { deliverAs: entry.deliverAs } : {}),
				};
				this.#refusedCall(
					"sendCustomMessage",
					{ api: "sendCustomMessage", text: message.content, form: "custom", ...options },
					() =>
						entry.extension
							? this.#sendThroughExtension(message, options)
							: s.sendCustomMessage(message, options),
				);
				return;
			}
			case "yieldQueue.enqueueWithReceipt": {
				const kind = `oracle-${n}`;
				const delivery = `Background ${n}`;
				const runs = this.#runOrdinal;
				this.#registerYieldKind(kind, entry.outside);
				this.#refusedCall(
					"yieldQueue.enqueueWithReceipt",
					{ api: "yieldQueue.enqueueWithReceipt", text: delivery, form: "custom", yieldKind: kind },
					() => s.yieldQueue.enqueueWithReceipt(kind, delivery),
					completion => this.#checkYieldRefusal(kind, delivery, runs, completion),
				);
				return;
			}
			case "runEphemeralTurn": {
				const question = `Side question ${n}`;
				if (entry.btw)
					this.#refusedCall("btw", { api: "runEphemeralTurn", text: question }, () =>
						runBtwTurn(s, {
							question,
							conversationKey: `oracle-${n}`,
							onTextDelta: () => {},
							signal: new AbortController().signal,
						}),
					);
				else
					this.#refusedCall("runEphemeralTurn", { api: "runEphemeralTurn", text: question }, () =>
						s.runEphemeralTurn({
							promptText: question,
							origin: "outside",
							...(entry.readTools ? { readTools: { names: ["probe"], maxRounds: 1 } } : { tools: false }),
						}),
					);
				return;
			}
			case "navigateTree-summarize": {
				const target = this.#lastRequestEntry() ?? this.#dispose?.lastRequest ?? "";
				this.#refusedCall("branch-summary", { api: "navigateTree-summarize" }, () =>
					s.navigateTree(target, { summarize: true, origin: "outside" }),
				);
				return;
			}
			case "compact": {
				const mode = entry.mode ? { mode: entry.mode } : {};
				this.#refusedCall("compact", { api: "compact", ...mode }, () =>
					s.compact(undefined, { origin: "outside", ...mode }),
				);
				return;
			}
			case "resume":
				this.#refusedCall("resume", { api: "resume" }, () => s.resume());
				return;
			case "retry":
				this.#refusedCall("retry", { api: "retry" }, () => s.retry());
				return;
			case "steer":
				this.#refusedCall("steer", { api: "steer", text, form: "user" }, () => s.steer(text));
				return;
			case "followUp":
				this.#refusedCall("followUp", { api: "followUp", text, form: "user" }, () =>
					s.followUp(text, undefined, PERSON),
				);
				return;
			case "queueDeferredMessage":
				this.#refusedCall("queueDeferredMessage", { api: "queueDeferredMessage", text, form: "custom" }, () =>
					s.queueDeferredMessage({
						role: "custom",
						customType: REFUSED_CUSTOM,
						content: text,
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				);
				return;
			case "deliverIrcMessage":
				this.#refusedCall("deliverIrcMessage", { api: "deliverIrcMessage", text, form: "custom" }, () =>
					s.deliverIrcMessage({ id: `irc-${n}`, from: "peer", to: "main", body: text, ts: 0 }),
				);
				return;
			case "generateTitle":
				this.#refusedCall("generateTitle", { api: "generateTitle", text }, () => s.generateTitle(text));
				return;
			case "branchFromBtw": {
				const state = this.#dispose;
				const answer = reply([{ type: "text", text: `Side answer ${n}` }], "stop");
				this.#refusedCall("branchFromBtw", { api: "branchFromBtw", text }, () =>
					s.branchFromBtw(text, answer, state?.leaf ?? "", state?.sessionId ?? ""),
				);
				return;
			}
			case "joinActiveTurn":
				// It resolves `false` once disposal began (agent-session.ts 15425), so the caller keeps
				// its content; nothing is handed back.
				this.#refusedCall("joinActiveTurn", { api: "joinActiveTurn", text, form: "user" }, () =>
					s.joinActiveTurn(text),
				);
				return;
		}
	}

	/**
	 * A send through the test extension's `sendMessage` (runtime-init.ts 79-107): the session send it made, which the
	 * host's send observer hands over, and whose failure the host reports (`sendErrors`).
	 */
	#sendThroughExtension(
		message: { customType: string; content: string; display: boolean },
		options: { triggerTurn: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" },
	): Promise<unknown> {
		this.#extensionSend = undefined;
		this.#extension?.sendMessage(message, options);
		const send = this.#extensionSend;
		if (send) return send;
		this.#fail("HARNESS", "the test extension's sendMessage reached no session send");
		return Promise.resolve(undefined);
	}

	/**
	 * One refused call after dispose's onset: a driven call of `kind` with its `publicEntry`
	 * descriptor, and no entry, enqueue or side operation. When the call settles, one `entry-refused` reports its actual
	 * result, then its `driven-call-end`. The hand-back is the prompt the session handed back before the call returned;
	 * one that came later is left out, so the model rejects the missing hand-back, and the notes name it. `check` adds a
	 * route's own assertions on the result.
	 */
	#refusedCall(
		kind: CallKind,
		entry: PublicEntry,
		invoke: () => unknown,
		check?: (completion: Completion) => void,
	): void {
		const call = this.#beginCall([], kind, entry);
		const capture: RefusedCapture = { text: entry.text, returned: false };
		this.#refusedCalls.push(capture);
		let result: unknown;
		try {
			result = this.#drive(call, invoke);
		} catch (error) {
			result = Promise.reject(error);
		}
		capture.returned = true;
		const completion = Promise.resolve(result).then(
			(value): Completion => (value === undefined ? { kind: "return-void" } : { kind: "return", value }),
			(error: unknown): Completion => ({
				kind: "reject",
				name: error instanceof Error ? error.name : typeof error,
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		this.#background(
			`refused ${entry.api}`,
			completion.then(settled => {
				this.#refusedCalls.splice(this.#refusedCalls.indexOf(capture), 1);
				this.#note(`refused ${entry.api} settled: ${JSON.stringify(settled)}`);
				check?.(settled);
				const dropped = capture.late ? undefined : capture.dropped;
				const handBack = dropped && {
					text: dropped.text,
					...(dropped.reason !== undefined ? { reason: dropped.reason } : {}),
					...(dropped.followUps ? { followUps: dropped.followUps } : {}),
				};
				this.#apply({
					type: "entry-refused",
					call: call.id,
					completion: settled,
					...(handBack ? { handBack } : {}),
				} as unknown as Event);
				this.#endCall(call);
			}),
		);
	}

	/**
	 * A yield delivery after dispose's onset: its receipt rejects, never resolving and never left
	 * pending at a quiet point, with the reason of its path ("Session is disposed." while the delivery epoch is current,
	 * "Yield queue entry became stale: <kind>" once dispose's teardown bumped it), and no run starts and nothing records
	 * it. The notes name the reason each path gave.
	 */
	#checkYieldRefusal(kind: string, delivery: string, runs: number, completion: Completion): void {
		if (completion.kind !== "reject") {
			this.#fail("SAFETY", `yield delivery ${kind} after dispose's onset: its receipt resolved`);
			return;
		}
		const reasons = [SESSION_DISPOSED_ERROR, `Yield queue entry became stale: ${kind}`];
		if (!reasons.includes(completion.message)) {
			this.#fail(
				"OBSERVATION",
				`yield delivery ${kind} after dispose's onset rejected with "${completion.message}", not one of ${JSON.stringify(reasons)}`,
			);
			return;
		}
		this.#note(`yield delivery ${kind} refused with "${completion.message}"`);
		if (this.#runOrdinal !== runs) {
			this.#fail("SAFETY", `yield delivery ${kind} after dispose's onset started a run`);
			return;
		}
		const file = this.session.sessionFile;
		const saved = file !== undefined && fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(delivery);
		if (saved || JSON.stringify(this.agent.state.messages).includes(delivery))
			this.#fail("SAFETY", `yield delivery ${kind} after dispose's onset was recorded`);
	}

	/**
	 * A driven call the adapter does not await. Readiness counts it pending in its setup: until it
	 * settles, or a claim names one of `ids` (with none, until a run starts after it).
	 */
	#background(label: string, work: Promise<unknown>, ids: readonly string[] = []): void {
		const call = { label, ids, startRun: this.#runOrdinal, work };
		this.#backgroundCalls.add(call);
		const done = (): void => {
			this.#backgroundCalls.delete(call);
		};
		work.then(done, done);
		work.catch(error => this.#note(`${label} rejected: ${error instanceof Error ? error.message : String(error)}`));
	}

	/** Whether a driven call left its setup: a claim named one of its ids, or with none, a run started after it. */
	#claimedSince(call: { ids: readonly string[]; startRun: number }): boolean {
		return call.ids.length > 0 ? call.ids.some(id => this.#claimedIds.has(id)) : this.#runOrdinal > call.startRun;
	}

	/**
	 * A tool whose executions readiness waits for: the loop awaits a tool's execute with no config callback. The next
	 * execution after {@link holdNextToolExecution} first waits on that hold, still pending work.
	 */
	#tracked(tool: AgentTool): AgentTool {
		return {
			...tool,
			execute: (...args: Parameters<AgentTool["execute"]>) => {
				const hold = this.#toolHold;
				if (!hold) return this.#track(`tool ${tool.name}`, tool.execute(...args));
				this.#toolHold = undefined;
				args[2]?.addEventListener("abort", () => hold.aborted.resolve(), { once: true });
				if (args[2]?.aborted) hold.aborted.resolve();
				hold.reached.resolve();
				this.progress++;
				return this.#track(
					`held tool ${tool.name}`,
					hold.gate.promise.then(() => tool.execute(...args)),
				);
			},
		};
	}

	/**
	 * Control seam (rows N4a, N4b): the next tracked tool execution waits until `release`, after its reply ended, and
	 * stays pending work meanwhile; `aborted` resolves once the run's abort reaches that execution's signal.
	 */
	holdNextToolExecution(): { reached: Promise<void>; aborted: Promise<void>; release: () => void } {
		const hold = {
			reached: Promise.withResolvers<void>(),
			aborted: Promise.withResolvers<void>(),
			gate: Promise.withResolvers<void>(),
		};
		this.#toolHold = hold;
		return { reached: hold.reached.promise, aborted: hold.aborted.promise, release: () => hold.gate.resolve() };
	}

	/**
	 * Control seam (row U and the compact and handoff rows dispose cancels): the next
	 * side request parks at the fake side provider until `release`, which answers it as the provider would have at
	 * once; `reached` gives its request ID.
	 */
	holdNextSideRequest(): { reached: Promise<string>; release: () => void } {
		const hold = { reached: Promise.withResolvers<string>(), gate: Promise.withResolvers<void>() };
		this.#sideRequestHold = hold;
		return { reached: hold.reached.promise, release: () => hold.gate.resolve() };
	}

	/**
	 * Control seam (the user-cancel row): a person's cancel of the branch summary in
	 * flight, as the TUI's interrupt key makes it (selector-controller.ts 1894-1899): `abort{target:"sides", sideIds}`
	 * at the call, then `session.abortBranchSummary()` (agent-session.ts 19168-19170). It aborts no run.
	 */
	cancelBranchSummary(): void {
		const op = this.#sideOp;
		if (op?.kind !== "branch-summary") {
			this.#fail("HARNESS", "branch summary cancel with no summary in flight");
			return;
		}
		op.summaryAbort ??= "cancelled";
		this.#apply({ type: "abort", target: "sides", sideIds: [op.id] });
		this.session.abortBranchSummary();
	}

	/**
	 * Control seam (rows N8a, N8c): the next refusal report's write waits at its mkdir of the artifacts directory
	 * (agent-session.ts 6991) until `release`, so every save queued behind it on the session's persistence tail waits
	 * too; `writing` resolves once the write reached the hold. `span` gives the event counts at the hold's reach and at
	 * its release, so a row can place saves inside the time the write was held. The product suite holds the same step
	 * (agent-session-refusal-hold.test.ts 8300-8315).
	 */
	holdNextReportWrite(): {
		writing: Promise<void>;
		release: () => void;
		span: () => { reached?: number; released?: number };
	} {
		const hold = { claimed: false };
		const span: { reached?: number; released?: number } = {};
		const writing = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		this.#reportHold = hold;
		const conformance = this;
		const mkdir = fs.promises.mkdir;
		vi.spyOn(fs.promises, "mkdir").mockImplementation(async function (this: typeof fs.promises, ...args) {
			if (
				hold.claimed &&
				conformance.#reportHold === hold &&
				args[0] === conformance.session.sessionManager.getArtifactsDir()
			) {
				conformance.#reportHold = undefined;
				span.reached = conformance.events.length;
				writing.resolve();
				await gate.promise;
			}
			await mkdir.apply(this, args);
		});
		return {
			writing: writing.promise,
			release: () => {
				span.released ??= this.events.length;
				gate.resolve();
			},
			span: () => ({ ...span }),
		};
	}

	/** Records `work` as pending until it settles and returns it unchanged, so its caller awaits the same promise. */
	#track<T>(name: string, work: T): T {
		if (work instanceof Promise) {
			this.#pendingWork.set(work, name);
			const done = (): void => {
				this.#pendingWork.delete(work);
			};
			work.then(done, done);
		}
		return work;
	}

	/**
	 * Control seam: the next `scheduler.wait` the session makes, such as a post-prompt
	 * task's delay (agent-session.ts 8078), waits until `release`, or rejects as the real wait does when its signal
	 * aborts; `delay` is that call's delay once it came. A wait whose signal is already aborted leaves the hold.
	 */
	holdScheduledWait(): { readonly delay: () => number | undefined; readonly release: () => void } {
		const hold = { gate: Promise.withResolvers<void>(), delay: undefined as number | undefined };
		this.#scheduledWaitHold = hold;
		return { delay: () => hold.delay, release: () => hold.gate.resolve() };
	}

	/**
	 * Control seam (rows Q, S and M): the session's next image preparation
	 * (`normalizeModelContextImages`, which agent-session.ts 12870-12874 and session-provider-boundary.ts 320-322 call)
	 * waits until `release`, as the product suite's image hold does (agent-session-refusal-hold.test.ts 5330-5339).
	 */
	holdNextImagePreparation(): { reached: Promise<void>; release: () => void } {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
			reached.resolve();
			await gate.promise;
			return normalize(images, options);
		});
		return { reached: reached.promise, release: () => gate.resolve() };
	}

	/**
	 * Control seam (row A): the session's next usage check before a model call
	 * (agent-session.ts 16244, through `#runUsageAwarePreflight`) waits until `release`, then commits a fallback, as the
	 * product suite's hold does (agent-session-refusal-hold.test.ts 5234-5238). If the check's signal aborts first (the
	 * onset aborts every usage check, 10074), it ends at once with false, as the real check does.
	 */
	holdNextUsageCheck(): { reached: Promise<void>; release: () => void } {
		const hold = { reached: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() };
		this.#usageHold = hold;
		return { reached: hold.reached.promise, release: () => hold.gate.resolve() };
	}

	/**
	 * Control seam (rows Q, S, M and A): one public entry, which no move makes, whose preparation
	 * a row holds across dispose's onset ({@link holdNextImagePreparation}, {@link holdNextUsageCheck}). It reports the
	 * entry and its driven call and resolves with the call's completion. None of these routes carries a submission, so
	 * no input result reports what the caller got: the row asserts the documented result itself.
	 * Each `setupGuard` names the checks its route makes after the hold:
	 * - `steer`: a person steer with an image (`#queueUserMessage`, agent-session.ts 15624-15631: dispose, then the
	 *   session generation);
	 * - `synthetic-followUp`: an agent's synthetic follow-up with an image, a developer message (15372-15373: dispose);
	 * - `custom`: an agent's custom message with an image, delivered as a steer (16617-16618: dispose);
	 * - `user-wake`: a user-authored custom message that asks for a turn on an idle session (`#promptAgentInitiatedMessage`,
	 *   16225-16290: the agent-initiated custom message's P, S-direct and dispose).
	 */
	enterPrepared(route: PreparedRoute): Promise<Completion> {
		const s = this.session;
		const id = this.#newItem();
		const text = `${PREPARED_TEXT[route]} ${marker(id)}`;
		this.#texts.set(id, text);
		this.#note(`enter prepared ${route}`);
		const entry = { type: "entry", id, rawText: text } as const;
		let call: DrivenCall;
		let work: () => Promise<unknown>;
		if (route === "steer") {
			this.#explicit.add(id);
			call = this.#beginCall([], "steer");
			this.#apply({
				...entry,
				kind: "explicit",
				content: "user",
				source: "direct",
				attribution: "user",
				setupGuard: ["S-direct", "dispose"],
				...this.#entryOf(call, id),
			});
			work = () => s.steer(text, [PREPARED_IMAGE], PERSON);
		} else if (route === "synthetic-followUp") {
			call = this.#beginCall([], "followUp");
			this.#apply({
				...entry,
				kind: "automatic",
				content: "developer",
				source: "direct",
				attribution: "agent",
				setupGuard: ["dispose"],
				...this.#entryOf(call, id),
			});
			work = () => s.followUp(text, [PREPARED_IMAGE], { synthetic: true });
		} else {
			const wake = route === "user-wake";
			call = this.#beginCall(wake ? [id] : [], "sendCustomMessage");
			this.#apply({
				...entry,
				kind: "automatic",
				content: "custom",
				source: wake ? "user-wake" : "custom-message",
				customType: PREPARED_CUSTOM,
				display: true,
				attribution: wake ? "user" : "agent",
				...(wake ? { triggerTurn: true } : {}),
				setupGuard: wake ? ["P", "S-direct", "dispose"] : ["dispose"],
				...this.#entryOf(call, id),
			} as unknown as Event);
			work = () =>
				wake
					? s.sendCustomMessage(
							{ customType: PREPARED_CUSTOM, content: text, display: true, attribution: "user" },
							{ triggerTurn: true },
						)
					: s.sendCustomMessage(
							{
								customType: PREPARED_CUSTOM,
								content: [{ type: "text", text }, PREPARED_IMAGE],
								display: true,
								attribution: "agent",
							},
							{ deliverAs: "steer" },
						);
		}
		const completion = this.#drive(call, work)
			.then(
				(value): Completion => (value === undefined ? { kind: "return-void" } : { kind: "return", value }),
				(error: unknown): Completion => ({
					kind: "reject",
					name: error instanceof Error ? error.name : typeof error,
					message: error instanceof Error ? error.message : String(error),
				}),
			)
			.finally(() => this.#endCall(call));
		this.#background(`prepared ${route}`, completion, [id]);
		return completion;
	}

	/**
	 * Control seam (row W): the dispose move starts inside the next call of the session's public
	 * `whenWorkPoolYieldSettled`, which an IRC wake makes once the idle delivery window's close took its records
	 * (agent-session.ts 2703-2704, then 2859). The onset then lands between the wake's start and its
	 * callback, which keeps the records without a turn (2860-2864). A dispose in the delivery's own step comes too early:
	 * the records still wait in the bridge, and the onset's flush records them (10078).
	 */
	disposeAtNextIrcWake(): void {
		const session = this.session;
		const settled = session.whenWorkPoolYieldSettled.bind(session);
		const spy = vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			spy.mockRestore();
			if (!(new Error().stack ?? "").includes("startIrcWake"))
				this.#fail("HARNESS", "whenWorkPoolYieldSettled was first called outside an IRC wake's start");
			this.moves.push({ type: "dispose" });
			this.#note("move dispose, at the IRC wake's start");
			this.#startDispose();
			return settled();
		});
	}

	/**
	 * Control seam: the open provider call streams `start` with a text-only partial and stays open, as
	 * a reply does between its `start` and its end. `responseId` replaces the call's own (`null`: none), for the
	 * negative control of a saved reply that matches no call.
	 */
	async openTextReply(options: { responseId?: string | null } = {}): Promise<void> {
		const call = this.#calls.find(candidate => !candidate.ended);
		if (!call) {
			this.#fail("HARNESS", "text reply with no open provider call");
			return;
		}
		call.started = true;
		const responseId = options.responseId === undefined ? call.responseId : (options.responseId ?? undefined);
		const partial = reply([{ type: "text", text: `Reply to ${call.request}` }], "stop", responseId);
		call.stream.push({ type: "start", partial });
		await this.quiesce();
	}

	/**
	 * Control seam: move `append entry` at the next `message_end` the session forwards, while that
	 * message's save is queued.
	 */
	appendEntryAtNextMessageEnd(): void {
		this.#appendAtMessageEnd = true;
	}

	/**
	 * The test extension appends its state entry at the leaf through the public `appendEntry`, which every host binds to
	 * `sessionManager.appendCustomEntry` (runtime-init.ts 122-124, extension-ui-controller.ts 396-398, acp-agent.ts
	 * 3678-3680).
	 */
	#appendExtensionEntry(): void {
		this.progress++;
		if (!this.#extension) {
			this.#fail("HARNESS", "the test extension's API was not captured");
			return;
		}
		this.#extension.appendEntry(EXTENSION_ENTRY_TYPE, { move: this.moves.length });
	}

	/**
	 * A person prompt on an idle session with its public result: `session.prompt(text, {origin:"outside"})`, or for
	 * `custom` `session.promptCustomMessage` with a visible user-attributed custom message. The entry carries the
	 * submission the adapter expects (`api:"prompt"` or `"custom"`, no throw on drop; normal form: a visible message whose
	 * model, display, raw and chip text are the typed text). `onPromptAdmitted` fires at the idle setup start
	 * (`setup-start-admitted`); `onPromptQueued` is counted. When the call settles, `input-result` reports what the
	 * promise resolved and the counts: admitted when the prompt claimed the session, dropped when the session handed a
	 * prompt back, or a custom prompt resolved false unclaimed after its setup's cost-gate refusal or an abort or reset
	 * (no hook fires for it), each with its phase ({@link #dropPhase}). A rejected call (the usage denial in setup, a busy
	 * session) has no public result. A `followUp` goes in `PromptOptions.followUps` with the TUI's queue intent
	 * (`streamingBehavior: "followUp"`), for a person prompt or a custom one: the session keeps it off every queue until
	 * the prompt reaches the agent, then queues it as a follow-up, which `agent.followUp` shows; a prompt that never gets
	 * there hands it back with itself (prompt-follow-ups.ts). It is an explicit entry of its own, guarded by its prompt's
	 * generation check, with no public result apart from its prompt's. The prompt's `submission.followUps` is `true`
	 * exactly when it owns a nonempty follow-up list, fixed when the entry opens.
	 */
	#personPrompt(id: string, text: string, custom = false, followUp?: { id: string; text: string }): Promise<void> {
		this.#explicit.add(id);
		const counts = { queued: 0, admitted: 0, claimed: false, cancels: this.#cancels };
		this.#submissions.set(id, counts);
		// `promptCustomMessage` writes no latch: only `prompt` is a driven call of its own.
		const driven = custom ? undefined : this.#beginCall(followUp ? [id, followUp.id] : [id], "prompt");
		const form = {
			model: text,
			displayText: text,
			rawText: text,
			chipText: text,
			attribution: "user",
			display: true,
			synthetic: false,
		} as const;
		this.#apply(
			custom
				? {
						type: "entry",
						id,
						kind: "explicit",
						content: "custom",
						source: "direct",
						customType: CUSTOM_PROMPT,
						display: true,
						attribution: "user",
						setupGuard: ["P", "dispose"],
						...this.#entryOf(driven, id),
						submission: {
							api: "custom",
							...(followUp ? { followUps: true } : {}),
							normalForm: { role: "custom", customType: CUSTOM_PROMPT, ...form },
						},
					}
				: {
						type: "entry",
						id,
						kind: "explicit",
						content: "user",
						source: "direct",
						rawText: text,
						attribution: "user",
						setupGuard: ["P", "dispose"],
						...this.#entryOf(driven, id),
						submission: {
							api: "prompt",
							...(followUp ? { followUps: true } : {}),
							normalForm: { role: "user", ...form },
						},
					},
		);
		if (followUp) {
			this.#explicit.add(followUp.id);
			this.#apply({
				type: "entry",
				id: followUp.id,
				kind: "explicit",
				content: "user",
				source: "direct",
				rawText: followUp.text,
				attribution: "user",
				setupGuard: ["P", "dispose"],
				...this.#entryOf(driven, followUp.id),
			});
		}
		this.#promptPending = true;
		const callbacks = {
			...PERSON,
			onPromptQueued: () => {
				counts.queued++;
			},
			onPromptAdmitted: () => {
				counts.admitted++;
				if (counts.queued === 0) this.#apply({ type: "setup-start-admitted", id });
			},
		};
		const withFollowUp = followUp
			? { ...callbacks, streamingBehavior: "followUp" as const, followUps: [followUp.text] }
			: callbacks;
		const call = custom
			? this.session.promptCustomMessage(
					{ customType: CUSTOM_PROMPT, content: text, display: true, attribution: "user" },
					withFollowUp,
				)
			: this.#drive(driven!, () => this.session.prompt(text, withFollowUp));
		return call
			.then(returned => {
				this.#note(`prompt ${id} returned ${String(returned)}`);
				const drop = this.#drops.get(id);
				const unclaimed = custom && !returned && !counts.claimed;
				const dropPhase = drop
					? this.#dropPhase(id, drop.refused, drop.stack, "prompt")
					: unclaimed && this.#setupCostCapRefused()
						? "refused"
						: unclaimed && counts.cancels !== this.#cancels
							? "turn-setup"
							: undefined;
				if (drop && dropPhase === undefined) return;
				this.#apply({
					type: "input-result",
					id,
					outcome: dropPhase ? "dropped" : returned && counts.claimed ? "admitted" : "not-admitted",
					returned,
					...(dropPhase ? { dropPhase } : {}),
					...(dropPhase && drop?.reason ? { dropReason: drop.reason } : {}),
					queued: counts.queued,
					admitted: counts.admitted,
				});
			})
			.catch((error: unknown) => {
				this.#onPromptRejected(error);
				throw error;
			})
			.finally(() => {
				this.#promptPending = false;
				if (driven) this.#endCall(driven);
			});
	}

	/**
	 * Public entries and the setup checks their route makes: a person prompt
	 * on an idle session checks the prompt generation (P) before it claims; a person follow-up checks only the session
	 * generation as it queues (S-direct, `#queueUserMessage`); `sendUserMessage` prompts like a person prompt while idle
	 * (P), queues while the session streams (P and S-direct, agent-session.ts:12912-12927), and under a refusal holds text
	 * without authority as a follow-up for the next explicit request (`#keepPromptForExplicitRequest`: its prompt
	 * generation and `#queueUserMessage`'s session generation, P and S-direct).
	 * IRC and background deliveries make no setup check.
	 */
	#enter(route: EntryRoute): void {
		if (this.#dispose?.begun !== undefined) {
			this.#refuseCall(REFUSED_ROUTES[route]);
			return;
		}
		const s = this.session;
		const settle = (id: string, label: string, work: Promise<unknown>, ids: readonly string[] = [id]) =>
			this.#background(
				label,
				work.finally(() => this.#paths.delete(id)),
				ids,
			);
		switch (route) {
			case "prompt":
			case "keyword":
			case "long":
			case "custom": {
				const id = this.#newItem();
				const text =
					route === "keyword"
						? `Person prompt ultrathink ${marker(id)}`
						: route === "custom"
							? `Custom prompt ${marker(id)}`
							: route === "long"
								? `Person prompt ${marker(id)}\n${LONG_TEXT}`
								: `Person prompt ${marker(id)}`;
				if (route === "long") this.#seeded = true;
				this.#texts.set(id, text);
				this.#paths.set(id, "direct");
				settle(
					id,
					route === "custom" ? "custom prompt" : "prompt",
					this.#personPrompt(id, text, route === "custom"),
				);
				return;
			}
			case "followUps": {
				const id = this.#newItem();
				const followUp = this.#newItem();
				const text = `Person prompt ${marker(id)}`;
				const followUpText = `Person follow-up ${marker(followUp)}`;
				this.#texts.set(id, text);
				this.#texts.set(followUp, followUpText);
				this.#paths.set(id, "direct");
				this.#paths.set(followUp, "queued");
				settle(
					id,
					"prompt with follow-ups",
					this.#personPrompt(id, text, false, { id: followUp, text: followUpText }),
					[id, followUp],
				);
				return;
			}
			case "followUp": {
				const id = this.#newItem();
				const text = `Person follow-up ${marker(id)}`;
				this.#texts.set(id, text);
				this.#explicit.add(id);
				this.#paths.set(id, "queued");
				// A followUp on an idle session can save its input inside the call; one while streaming only queues it.
				const call = this.#beginCall(s.isStreaming ? [] : [id], "followUp");
				// `followUp` resolves void: its entry carries its submission and it has no public result.
				this.#apply({
					type: "entry",
					id,
					kind: "explicit",
					content: "user",
					source: "direct",
					rawText: text,
					attribution: "user",
					setupGuard: ["S-direct", "dispose"],
					...this.#entryOf(call, id),
					submission: { api: "follow-up", normalForm: this.#userForm(text) },
				});
				// `followUp` resolves void: its one public result is the queue placement its callback reports.
				let queued = 0;
				settle(
					id,
					"followUp",
					this.#drive(call, () =>
						s.followUp(text, undefined, {
							...PERSON,
							onPromptQueued: () => {
								queued++;
							},
						}),
					)
						.then(() => {
							if (queued === 1)
								this.#apply({ type: "input-result", id, outcome: "queued", queued: 1, admitted: 0 });
						})
						.finally(() => this.#endCall(call)),
				);
				return;
			}
			case "ext":
			case "own": {
				const id = this.#newItem();
				const own = route === "own";
				const text = own ? `Relayed text ${marker(id)}` : `Extension text ${marker(id)}`;
				this.#texts.set(id, text);
				// The session's hold is private; the model's stands exactly when the product's does, and the path the
				// product then takes is checked at the entry's first observation.
				const path: EntryPath = !own && this.expected.holding ? "kept" : s.isStreaming ? "queued" : "direct";
				this.#paths.set(id, path);
				this.#submissions.set(id, { queued: 0, admitted: 0, claimed: false, cancels: this.#cancels });
				// `sendUserMessage` resolves void and throws `PromptDroppedError` on a drop: that throw is its one public
				// result. Only a direct send can save its input inside the call.
				const call = this.#beginCall(path === "direct" ? [id] : [], "send");
				this.#apply({
					type: "entry",
					id,
					kind: own ? "own" : "automatic",
					content: "user",
					source: "direct",
					rawText: text,
					attribution: "user",
					setupGuard: path === "queued" || path === "kept" ? ["P", "S-direct", "dispose"] : ["P", "dispose"],
					...this.#entryOf(call, id),
					submission: { api: "send", throwOnDrop: true, normalForm: this.#userForm(text) },
				});
				settle(
					id,
					own ? "sendUserMessage outside" : "sendUserMessage",
					this.#drive(call, () => (own ? s.sendUserMessage(text, PERSON) : s.sendUserMessage(text)))
						.catch((error: unknown) => {
							if (error instanceof PromptDroppedError) {
								const drop = this.#drops.get(id);
								const dropPhase = this.#dropPhase(
									id,
									drop?.refused ?? false,
									drop?.stack ?? "a PromptDroppedError with no promptDropped callback",
									path,
								);
								if (dropPhase !== undefined)
									this.#apply({
										type: "input-result",
										id,
										outcome: "dropped",
										returned: null,
										thrown: "PromptDroppedError",
										dropPhase,
										...(drop?.reason ? { dropReason: drop.reason } : {}),
										queued: 0,
										admitted: 0,
									});
							}
							throw error;
						})
						.finally(() => this.#endCall(call)),
				);
				return;
			}
			case "irc": {
				const id = this.#newItem();
				this.#sources.set(id, "irc");
				// The bridge records a peer message as a visible agent-attributed `irc:incoming` custom message
				// (session/irc-bridge.ts:340-363).
				this.#apply({
					type: "entry",
					id,
					kind: "own",
					content: "custom",
					source: "irc-peer",
					peer: true,
					customType: "irc:incoming",
					display: true,
					attribution: "agent",
					setupGuard: [],
				});
				this.#queued.add(id);
				this.#ready.add(id);
				this.#apply({ type: "enqueue", id, queue: "aside" });
				const planIdle = s.getPlanModeState()?.enabled === true && !s.isStreaming;
				const call = this.#beginCall([id]);
				const delivered = s.deliverIrcMessage({
					id: `irc-${id}`,
					from: "peer",
					to: "main",
					body: `Peer ${marker(id)}`,
					ts: 0,
				});
				// In plan mode an idle peer message is recorded at once, with no turn and no message events
				// (irc-bridge.ts `deliver`, the `planModeEnabled()` branch): the model's no-turn plan-peer record, reported
				// once the call returns, after the save the call made.
				const planPeer = planIdle && !this.runActive && this.#markers(this.agent.state.messages).includes(id);
				this.#background(
					"deliverIrcMessage",
					delivered.finally(() => {
						if (planPeer)
							this.#apply({
								type: "fold",
								ids: [id],
								disposition: "record",
								route: "plan-peer",
								...this.#bindCall([id]),
							});
						this.#endCall(call);
					}),
					[id],
				);
				return;
			}
			case "yield":
			case "job": {
				const kind = route === "job" ? "own" : "automatic";
				const id = this.#newItem();
				const yieldKind = `oracle-${id}`;
				this.#registerYieldKind(yieldKind, route === "job");
				this.#sources.set(id, "yield");
				this.#apply({
					type: "entry",
					id,
					kind,
					content: "custom",
					source: "direct",
					customType: yieldKind,
					display: false,
					attribution: "agent",
					setupGuard: [],
				});
				this.#queued.add(id);
				this.#ready.add(id);
				this.#apply({ type: "enqueue", id, queue: "yield", kind: yieldKind });
				s.yieldQueue.enqueue(yieldKind, `Background ${marker(id)}`);
				return;
			}
		}
	}

	/**
	 * The first marked item each queue edit can target (the follow-up lane first), or undefined when it has none.
	 * Promotion moves only a follow-up; the session's text edits match only items sent with text.
	 */
	queueTarget(op: QueueOp): { id: string; lane: "steer" | "followUp"; message: AgentMessage } | undefined {
		if (op === "detach") {
			const message = this.agent.peekUndeliveredQueuedMessages().find(candidate => messageMarkers([candidate])[0]);
			const id = message && messageMarkers([message])[0];
			return message && id ? { id, lane: "followUp", message } : undefined;
		}
		if (op === "prioritize") {
			// Moving the first steer ahead changes nothing; the last of two or more is the move with an effect.
			const steering = this.agent.peekSteeringQueue().filter(message => messageMarkers([message]).length > 0);
			const message = steering.length > 1 ? steering.at(-1) : undefined;
			const id = message && messageMarkers([message])[0];
			return message && id ? { id, lane: "steer", message } : undefined;
		}
		const lanes = op === "promote" ? (["followUp"] as const) : (["followUp", "steer"] as const);
		for (const lane of lanes) {
			const queue = lane === "steer" ? this.agent.peekSteeringQueue() : this.agent.peekFollowUpQueue();
			for (const message of queue) {
				const id = messageMarkers([message])[0];
				if (!id) continue;
				if ((op === "remove" || op === "take" || op === "promote") && !this.#texts.has(id)) continue;
				return { id, lane, message };
			}
		}
		return undefined;
	}

	/**
	 * The person's interrupt as the TUI and RPC send it: `clearQueue({forInterrupt: true})`, then `abort()` with the
	 * person's interrupt label. The clear is the model's clear-editor (one capture and partition of queued and
	 * undelivered input); the abort wrapper reports the abort and its extraction of the input the clear marked.
	 */
	#interrupt(): void {
		this.#apply({ type: "queue-operation", call: { type: "clear-editor", forInterrupt: true } });
		const restored = this.session.clearQueue({ forInterrupt: true });
		const editor = [...restored.steering, ...restored.followUp].flatMap(message => markersIn(message));
		this.#note(`clearQueue(forInterrupt) restored to the editor [${editor.join(",")}]`);
		const call = this.#beginCall([], "interrupt");
		this.#background(
			"interrupt",
			this.#drive(call, () => this.session.abort({ reason: USER_INTERRUPT_LABEL })).finally(() =>
				this.#endCall(call),
			),
		);
	}

	/** One public queue edit, reported as the model's `queue-operation` with the call's own arguments. */
	#queueOp(op: QueueOp): void {
		const s = this.session;
		const target = this.queueTarget(op);
		const agentLane = target?.lane === "steer" ? "steering" : "followUp";
		switch (op) {
			case "clear":
				this.#apply({ type: "queue-operation", call: { type: "clear-editor", forInterrupt: false } });
				s.clearQueue();
				return;
			case "pop":
				this.#apply({ type: "queue-operation", call: { type: "pop" } });
				s.popLastQueuedMessage();
				return;
			case "clear-steer":
				this.#apply({ type: "queue-operation", call: { type: "clear", queue: "steer" } });
				this.agent.clearSteeringQueue();
				return;
			case "clear-follow-up":
				this.#apply({ type: "queue-operation", call: { type: "clear", queue: "followUp" } });
				this.agent.clearFollowUpQueue();
				return;
			case "clear-all":
				this.#apply({ type: "queue-operation", call: { type: "clear", whole: true } });
				this.agent.clearAllQueues();
				return;
			case "interrupt":
				this.#interrupt();
				return;
			case "detach":
				this.#apply({ type: "queue-operation", call: { type: "detach-undelivered" } });
				this.agent.withdrawUndeliveredQueuedMessages();
				return;
			case "replace": {
				// The keep lists drop the first marked item, the way a host edits its queue view and writes it back.
				const keep = (queue: readonly AgentMessage[]) => queue.filter(message => message !== target?.message);
				const steering = keep(this.agent.peekSteeringQueue());
				const followUp = keep(this.agent.peekFollowUpQueue());
				this.#apply({
					type: "queue-operation",
					call: { type: "replace-lanes", steer: messageMarkers(steering), followUp: messageMarkers(followUp) },
				});
				this.agent.replaceQueues(steering, followUp);
				return;
			}
			case "prioritize":
				if (!target) break;
				this.#apply({ type: "queue-operation", call: { type: "prioritize", ids: [target.id] } });
				this.agent.prioritizeSteering([target.message]);
				return;
		}
		if (!target) {
			this.#fail("HARNESS", `queue ${op} with no target`);
			return;
		}
		const text = this.#texts.get(target.id) ?? "";
		switch (op) {
			case "remove":
				this.#apply({ type: "queue-operation", call: { type: "remove", queue: target.lane, text } });
				s.removeQueuedMessage(text, agentLane);
				return;
			case "take":
				this.#apply({ type: "queue-operation", call: { type: "remove", queue: target.lane, text } });
				s.takeQueuedMessage(text, agentLane);
				return;
			case "drop":
				this.#apply({ type: "queue-operation", call: { type: "drop", targets: [target.id] } });
				s.dropQueuedMessages([target.message]);
				return;
			case "withdraw":
				this.#apply({ type: "queue-operation", call: { type: "withdraw", target: target.id } });
				s.withdrawQueuedMessage(target.message);
				return;
			case "promote":
				this.#apply({ type: "queue-operation", call: { type: "promote", text } });
				s.promoteQueuedMessage(text);
				return;
		}
	}

	#registerYieldKind(kind: string, outside: boolean): void {
		if (this.#yieldKinds.has(kind)) return;
		this.#yieldKinds.add(kind);
		this.session.yieldQueue.register<string>(kind, {
			build: entries => ({
				role: "custom",
				customType: kind,
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
			...(outside ? { outside: true } : {}),
		});
	}

	#control(route: ControlRoute): void {
		const id = this.#newItem();
		if (route === "resume") {
			this.#pendingResume = { id, generation: this.expected.generation };
			const call = this.#beginCall([], "resume");
			this.#background(
				"resume",
				this.#drive(call, () => this.session.resume())
					.catch(error => {
						// A resume the product refuses outright ("Nothing to resume") entered nothing.
						if (this.#pendingResume?.id === id) this.#pendingResume = undefined;
						throw error;
					})
					.finally(() => this.#endCall(call)),
			);
			return;
		}
		// A retry runs as a post-prompt continuation that checks usage first (`retry.usageAwareFallback` is on): its
		// setup ends on a prompt-generation change or on the post-prompt task signal.
		const call = this.#beginCall([], "retry");
		this.#apply({
			type: "entry",
			id,
			kind: "explicit",
			role: "control",
			setupGuard: ["P", "post-prompt", "dispose"],
			...this.#entryOf(call, id),
		});
		this.#pendingControl = id;
		this.#background(
			"retry",
			this.#drive(call, () => this.session.retry()).finally(() => this.#endCall(call)),
		);
	}

	/**
	 * Decides a pending resume's entry from what the product did: `agent.prompt` with an unmarked message is the
	 * directive arm (an explicit synthetic developer prompt), `agent.continue` the textless control arm. The product
	 * stamps the resume at its call; no refusal may have come between, or the deferred entry would misstate it.
	 */
	#resolveResume(promptMessages: readonly AgentMessage[] | undefined): void {
		const resume = this.#pendingResume;
		if (!resume) return;
		this.#pendingResume = undefined;
		if (this.expected.generation !== resume.generation) {
			this.#fail("HARNESS", `resume ${resume.id} resolved after a refusal changed the generation it was stamped at`);
			return;
		}
		if (!promptMessages) {
			this.#apply({
				type: "entry",
				id: resume.id,
				kind: "explicit",
				role: "control",
				setupGuard: ["P", "post-prompt", "dispose"],
			});
			this.#pendingControl = resume.id;
			return;
		}
		const directive = promptMessages.filter(message => this.#markers([message]).length === 0);
		if (directive.length !== 1) {
			this.#fail("SEAM", `resume prompt carried ${directive.length} unmarked messages, not one directive`);
			return;
		}
		this.#directiveMessages.set(directive[0]!, resume.id);
		this.#unmarked.push({ message: directive[0]!, id: resume.id });
		this.#directiveOf(textOf(contentOf(directive[0]!)), resume.id);
		// The directive is an idle direct prompt (`#promptWithAuthority`): its setup checks the prompt generation.
		this.#explicit.add(resume.id);
		this.#apply({
			type: "entry",
			id: resume.id,
			kind: "explicit",
			content: "developer",
			source: "direct",
			setupGuard: ["P", "dispose"],
		});
	}

	/**
	 * The session first reads the Agent's deliverable queue as it schedules a compaction continuation
	 * (`#scheduleCompactionContinuation`, agent-session.ts 8405). Deliverable input takes the queued branch, which
	 * enters nothing; otherwise the continuation is scheduled with the trigger its caller names: an interrupted manual
	 * compaction's resume (`#scheduleInterruptedTurnResume`). An automatic pass's caller is outside the domain and any
	 * other fails the run as HARNESS.
	 */
	#onDeliverableCheck(deliverable: boolean): void {
		// The Agent's queue is read often: a shallow stack names the scheduling caller.
		const frames = productFrames(16);
		if (frames[0]?.name !== "#scheduleCompactionContinuation") return;
		if (deliverable) return;
		const caller = frames.slice(1).find(frame => frame.name !== "<anonymous>")?.name ?? "";
		if (caller === "#scheduleInterruptedTurnResume") {
			this.#autoScheduled.push("interrupted-resume");
			return;
		}
		this.#fail(
			"HARNESS",
			`${COMPACTION_SCHEDULERS.has(caller) ? "automatic compaction continuation, outside the domain" : "compaction continuation from an unknown caller"}: ${chainOf(frames)}`,
		);
	}

	/**
	 * The session builds the scheduled continuation's eager nudges (`buildPostCompactionEagerNudges`, whose only caller
	 * is agent-session.ts 8427): the oldest scheduled continuation gets its fresh identity, until the session prompts
	 * with it ({@link #resolveAutoContinue}).
	 */
	#onAutoContinueBuilt(nudges: readonly object[]): void {
		this.progress++;
		const trigger = this.#autoScheduled.shift();
		if (trigger === undefined) {
			this.#fail("HARNESS", "a compaction continuation was built with none scheduled");
			return;
		}
		const stale = this.#autoBuilt;
		if (stale) this.#apply({ type: "auto-continue-dropped", trigger: stale.trigger, stage: "built", id: stale.id });
		this.#autoBuilt = { id: this.#newItem(), trigger, nudges };
	}

	/**
	 * The session's prompt with the built continuation: its one unmarked message other than the eager nudges is the
	 * synthetic developer prompt (agent-session.ts 8428-8443), bound by identity and entered as automatic input with no
	 * authority. Its copies in a later request's payload are named by their place among the directive
	 * texts, and two equal ones in one payload fail the run as HARNESS ({@link #stream}).
	 */
	#resolveAutoContinue(messages: readonly AgentMessage[]): void {
		const built = this.#autoBuilt;
		if (!built) return;
		this.#autoBuilt = undefined;
		const unmarked = messages.filter(
			message => this.#markers([message]).length === 0 && !built.nudges.includes(message),
		);
		if (unmarked.length !== 1) {
			this.#fail("SEAM", `the continuation prompt carried ${unmarked.length} unmarked messages, not one`);
			return;
		}
		const message = unmarked[0]!;
		const text = textOf(contentOf(message));
		this.#directiveMessages.set(message, built.id);
		this.#unmarked.push({ message, id: built.id });
		this.#autoTexts.add(text);
		this.#autoIds.add(built.id);
		this.#directiveOf(text, built.id);
		this.#apply({
			type: "entry",
			id: built.id,
			kind: "auto-continue",
			trigger: built.trigger,
			role: "input",
			authority: "none",
			driven: false,
			content: "developer",
			attribution: "agent",
			setupGuard: ["P", "post-prompt", "dispose"],
		});
	}

	/**
	 * A scheduled continuation never built (the queued branch or a skipped task) or a built one the session never
	 * prompted with (its setup ended first) is reported dropped at the next run start or the schedule's settle, never as
	 * HARNESS.
	 */
	#dropAutoContinue(): void {
		for (const trigger of this.#autoScheduled.splice(0))
			this.#apply({ type: "auto-continue-dropped", trigger, stage: "scheduled" });
		const built = this.#autoBuilt;
		if (!built) return;
		this.#autoBuilt = undefined;
		this.#apply({ type: "auto-continue-dropped", trigger: built.trigger, stage: "built", id: built.id });
	}

	/** Item IDs of `messages`, with each reloaded record under its current model ID ({@link #aliasOf}). */
	#markers(messages: readonly { role: string }[], loads?: number): string[] {
		if (this.#aliases.size === 0) return this.#rawMarkers(messages);
		return this.#rawMarkers(messages).map(id => this.#aliasOf(id, loads));
	}

	/**
	 * An item's current model ID: its latest reload's fresh ID, except in a request of a run that started before that
	 * reload (`loads`, {@link RunView}), whose private context keeps the original item.
	 */
	#aliasOf(id: string, loads?: number): string {
		const alias = this.#aliases.get(id);
		const load = this.#aliasLoads.get(id);
		return alias === undefined || (loads !== undefined && load !== undefined && load >= loads) ? id : alias;
	}

	/** Item IDs of `messages` as their content names them ({@link #itemsOf}). */
	#rawMarkers(messages: readonly { role: string }[]): string[] {
		return this.#itemsOf(messages).flat();
	}

	/**
	 * Item IDs of each message as its content names them: test markers, resume directives by object identity where the
	 * list holds the session's own objects, else by their place among the directive texts the list holds, summaries by
	 * their text, a promoted /btw answer (the one assistant message that is an item) by its marker, and keyword notices
	 * by their owner group. A serialized window (a compaction's conversation text) names its items in text order.
	 */
	#itemsOf(messages: readonly { role: string }[]): string[][] {
		const seen = new Map<string, number>();
		const tokens = messages.map((message): Token[] => {
			const directive = this.#directiveMessages.get(message);
			if (directive !== undefined) return [{ id: directive }];
			if ("summary" in message && typeof message.summary === "string") {
				const summary = this.#summaries.get(message.summary);
				if (summary !== undefined) return [{ id: summary }];
			}
			// A summary carrying retained prompts or archive blocks goes out as its summary text, then those quotes of
			// summarized records (agent compaction/messages.ts:292-301): the message is the summary's item.
			const content = contentOf(message);
			const lead: unknown = Array.isArray(content) ? content[0] : undefined;
			if (lead !== undefined) {
				const summary = this.#summaries.get(textOf([lead]));
				if (summary !== undefined) return [{ id: summary }];
			}
			if (message.role === "assistant") {
				const answer = markersIn(contentOf(message)).find(id => this.#answers.has(id));
				return answer === undefined ? [] : [{ id: answer }];
			}
			const notice = this.#noticeMessages.get(message);
			if (notice !== undefined) return [{ id: notice, notice: "" }];
			const text = textOf(contentOf(message));
			if ([...this.#noticeTexts, ...this.#summaries.keys()].some(candidate => text.includes(candidate)))
				return this.#textTokens(text);
			const found = markersIn(contentOf(message));
			if (found.length > 0) return found.map(id => ({ id }));
			for (const [candidate, ids] of this.#directives) {
				if (!text.includes(candidate)) continue;
				const index = seen.get(candidate) ?? 0;
				seen.set(candidate, index + 1);
				const id = ids[index];
				return id ? [{ id }] : [];
			}
			return [];
		});
		if (this.#noticeGroups.length > 0) this.#nameNotices(tokens.flat());
		return tokens.map(list => list.flatMap(token => (token.id === undefined ? [] : [token.id])));
	}

	#arm(source: ArmedSource): void {
		if (isDeferred(source)) {
			const call = this.#writtenRequest();
			if (!call) {
				this.#fail("HARNESS", `arm ${source} with no written and unaccepted main request`);
				return;
			}
			this.#deferredArm = { source, call, move: this.moves.length };
		}
		this.#armed = source;
		if (source === "cost-cap") {
			cfgSessionMaxCost.override(this.session.settings, 1);
			this.session.costGate.record(1.2);
		}
	}

	/** Whether arm `source` has a target now: a deferred arm needs a written main request that is not yet accepted. */
	armEnabled(source: ArmedSource): boolean {
		return !isDeferred(source) || this.#writtenRequest() !== undefined;
	}

	/**
	 * The open run's latest main request while it is written (the loop calls `onModelCallHandoff` and then the stream
	 * function in one step, agent-loop.ts 2721-2722) and the provider has neither started, refused nor ended it.
	 */
	#writtenRequest(): ProviderCall | undefined {
		const run = this.#run;
		const request = run && !run.ended ? run.requests.at(-1) : undefined;
		const call = this.#calls.find(candidate => candidate.request === request);
		return call && !call.started && !call.ended && !call.refused ? call : undefined;
	}

	/**
	 * A deferred arm fires at the end of a later move while its request is still written and unaccepted; a live branch
	 * or navigation between keeps that request (agent.ts 3041-3044: a live move neither aborts the loop nor replaces its
	 * abort controller). An arm whose request a move accepted or ended lapses unfired. The terminal kind is the transport
	 * refusal of that request. The classifier kind is the provider's answer; its refusal is reported from that reply at
	 * its `message_end` ({@link #onClassifierRefusal}).
	 */
	async #fireDeferred(): Promise<void> {
		const arm = this.#deferredArm;
		if (!arm || arm.move === this.moves.length || this.failure) return;
		this.#deferredArm = undefined;
		this.#armed = undefined;
		const call = arm.call;
		if (this.#writtenRequest() !== call) {
			this.#note(`${arm.source} lapsed: ${call.request} is no longer written and unaccepted`);
			return;
		}
		this.#note(`${arm.source} fires on ${call.request}`);
		if (arm.source === "deferred-terminal") this.#transportRefusal(call, "dispatch");
		else {
			call.ended = true;
			this.#refusals++;
			this.#classifierCall = call;
			const toolCalls: ToolCall[] =
				arm.source === "deferred-classifier-tools"
					? [{ type: "toolCall", id: `probe-${call.request}`, name: "probe", arguments: {} }]
					: [];
			// The -tools arm refuses after a completed call, as Anthropic streams it (anthropic.ts 2038, 2506, 2565,
			// 2583-2597, 2621-2626, 2690-2700): `start`, which accepts the request (the take,
			// agent-loop.ts 3114-3136) and without which the loop ignores the call's events (3150, 3201), then the call's
			// start, delta and end, then the refusal. A call only in the final message is dropped as incomplete, and
			// the reply stays a refusal without it (agent-loop.ts 3379-3405, 3392-3393): a recorded limit.
			const partial = reply(toolCalls, "toolUse", call.responseId);
			if (toolCalls.length > 0) {
				call.started = true;
				call.stream.push({ type: "start", partial: reply([], "toolUse", call.responseId) });
			}
			toolCalls.forEach((toolCall, contentIndex) => {
				call.stream.push({ type: "toolcall_start", contentIndex, partial });
				call.stream.push({ type: "toolcall_delta", contentIndex, delta: "{}", partial });
				call.stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
			});
			call.stream.push({
				type: "error",
				reason: "error",
				error: {
					...reply(toolCalls, "error", call.responseId),
					stopDetails: { type: "refusal" },
					errorMessage: CLASSIFIER_REFUSAL,
				},
			});
		}
		await this.quiesce();
	}

	/**
	 * Whether answer `outcome` fits the open call: a reply `tool-open` left streaming takes only the answer that finishes
	 * it; a live answer needs the call's live source and deliverable steering; `edits` and `eval` need the producer tools.
	 */
	answerEnabled(outcome: Answer): boolean {
		const call = this.#calls.find(candidate => !candidate.ended);
		if (call?.open) return outcome === "done";
		if (outcome === "edits" || outcome === "eval") return this.#producerTools;
		if (outcome === "live-accept" || outcome === "live-decline")
			return (
				call?.liveSteering !== undefined && !call.started && this.agent.peekDeliverableSteeringQueue().length > 0
			);
		return true;
	}

	/** The adapter's own normal form of plain user text a person or extension sends. */
	#userForm(text: string) {
		return {
			role: "user",
			model: text,
			displayText: text,
			rawText: text,
			chipText: text,
			attribution: "user",
			display: true,
			synthetic: false,
		} as const;
	}

	async #answer(outcome: Answer): Promise<void> {
		const call = this.#calls.find(candidate => !candidate.ended);
		if (!call) {
			this.#fail("HARNESS", "answer with no open provider call");
			return;
		}
		if (call.open) {
			const message = call.open;
			call.open = undefined;
			call.ended = true;
			call.stream.push({ type: "done", reason: "toolUse", message });
			return;
		}
		if (outcome === "fail") {
			call.ended = true;
			call.failed = true;
			this.#failedEnds.push(call);
			call.stream.push({
				type: "error",
				reason: "error",
				error: {
					...reply([], "error", call.responseId),
					errorMessage: "overloaded",
					errorId: AIError.create(AIError.Flag.Transient),
				},
			});
			return;
		}
		call.started = true;
		const message = reply([{ type: "text", text: `Reply to ${call.request}` }], "stop", call.responseId);
		call.stream.push({ type: "start", partial: message });
		if (outcome === "live-accept" || outcome === "live-decline") {
			// The response must be accepted (its take) before a live frame can join it.
			await this.quiesce();
			await this.#liveFrameOf(call, outcome === "live-accept");
		}
		if (outcome === "done" || outcome === "live-accept" || outcome === "live-decline") {
			call.ended = true;
			call.stream.push({ type: "done", reason: "stop", message });
			return;
		}
		const [name, count]: [string, number] =
			outcome === "edits"
				? ["write", NUDGE_EDITS]
				: outcome === "eval"
					? ["eval", 1]
					: outcome === "context"
						? ["context", 1]
						: ["probe", 1];
		const toolCalls = Array.from({ length: count }, (_, n): ToolCall => ({
			type: "toolCall",
			id: count === 1 ? `${name}-${call.request}` : `${name}-${call.request}-${n}`,
			name,
			arguments: {},
		}));
		const toolUse = reply(toolCalls, "toolUse", call.responseId);
		toolCalls.forEach((toolCall, contentIndex) => {
			call.stream.push({ type: "toolcall_start", contentIndex, partial: toolUse });
			call.stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: toolUse });
		});
		if (outcome === "tool-open") {
			call.open = toolUse;
			return;
		}
		call.ended = true;
		call.stream.push({ type: "done", reason: "toolUse", message: toolUse });
	}

	/**
	 * The provider takes the queued steering into the streaming response (`LiveSteering.claim`, live-steering.ts:58-98):
	 * the Agent dequeues it (`prepare-live`), the frame goes out as a live request holding the response's context plus
	 * the steering (`model-call-start{target:"live"}`, with the response's records plus the steering when they hold an
	 * output, `payload-sent`), and the provider accepts it (`live-accept`, reported by the Agent's `onInputSent`) or
	 * declines it (`live-decline`; the run sends it at its next boundary). A claim whose steering has no plain user form
	 * declines without a frame.
	 */
	async #liveFrameOf(call: ProviderCall, accept: boolean): Promise<void> {
		this.#liveTaking = true;
		this.#liveTaken = [];
		let claim: LiveSteerClaim | undefined;
		try {
			claim = await call.liveSteering?.claim(new AbortController().signal);
		} finally {
			this.#liveTaking = false;
		}
		const taken = this.#liveTaken;
		if (!claim) {
			if (taken.length > 0) {
				this.#apply({ type: "live-decline" });
				this.#declined.push(...taken);
			}
			return;
		}
		const request = `r${this.#nextRequest++}`;
		const ids = claim.messages.flatMap(message => this.#markers([message]));
		const context = [...call.payload, ...ids];
		const records = [...call.records, ...ids];
		this.#apply({
			type: "model-call-start",
			id: request,
			target: "live",
			ids,
			context,
			includeInterruptedThinking: call.includeInterruptedThinking,
			...(records.some(id => this.#outputIds.has(id)) ? { recordContext: records } : {}),
			...(call.staleToolResults.length > 0 ? { staleToolResults: call.staleToolResults } : {}),
		});
		const run = this.#run;
		if (run) for (const id of ids) if (!run.origins.has(id)) run.origins.set(id, request);
		// `LiveSteeringChannel.claim` writes the frame after `toProvider`, before the claim returns (live-steering.ts).
		this.#apply({ type: "request-written", request, ids });
		this.#liveFrames.push({ request, ids });
		this.#apply({ type: "payload-sent", request, context });
		if (accept) {
			this.#liveFrame = { request, ids, context };
			try {
				claim.accept();
			} finally {
				this.#liveFrame = undefined;
			}
			return;
		}
		claim.reject();
		this.#apply({ type: "live-decline", request });
		this.#declined.push(...ids);
	}

	/**
	 * Awaits a session transition that can wait for a turn it starts itself: `abortForRewind` waits for idle, and a
	 * queued yield notice's idle delivery window can start a turn inside it (agent-session.ts `#resetInFlight` →
	 * `#openIdleDeliveryWindow`). That turn's request would wait for an answer that the schedule gives only
	 * after the move returns, so each call that opens meanwhile gets a plain reply, as {@link settle} gives, and the
	 * turn shows as events instead of a stall.
	 */
	async #answeringInjectedTurns<T>(work: Promise<T>): Promise<T> {
		const settled = work.then(
			() => true,
			() => true,
		);
		try {
			while (true) {
				const opened = Promise.withResolvers<boolean>();
				this.#onCallOpened = () => opened.resolve(false);
				if (await Promise.race([settled, opened.promise])) return await work;
				this.#onCallOpened = undefined;
				await this.quiesce();
				if (this.openCall) await this.#answer("done");
			}
		} finally {
			this.#onCallOpened = undefined;
		}
	}

	/**
	 * A prompt that a live branch or navigation left before acceptance, and whose run then ends with an error or an
	 * abort, is missing from the product's transcript while the model keeps it, which records a request's own written
	 * input at such an ending: a known product fault, tagged when the
	 * transcripts differ only by such input.
	 */
	#errorAfterMoveTag(transcript: readonly string[], modelTranscript: readonly string[]): string {
		const run = this.#settledRun;
		const lost = modelTranscript.filter(id => !transcript.includes(id));
		const ending = run?.terminal.some(turn => turn.outcome === "error")
			? "error"
			: run?.aborted
				? "abort"
				: undefined;
		return run !== undefined &&
			ending !== undefined &&
			lost.length > 0 &&
			run.moved &&
			lost.every(id => run.scope.includes(id) || run.movedOff.has(id)) &&
			JSON.stringify(modelTranscript.filter(id => !lost.includes(id))) === JSON.stringify(transcript)
			? ` [${ending} after navigation]`
			: "";
	}

	/** Answers every open call with a plain reply until the session is idle, a parked side request or pass first. */
	async settle(): Promise<void> {
		this.#dropAutoContinue();
		if (this.#heldOp?.parked) {
			this.#release();
			await this.quiesce();
		}
		for (let round = 0; round < 24 && !this.failure; round++) {
			if (this.#parkedPass) {
				this.#parkedPass();
				await this.quiesce();
			}
			if (!this.openCall) {
				if (!this.agent.state.isStreaming && !this.runActive) return;
				await this.quiesce();
				if (this.#parkedPass) continue;
				if (!this.openCall) {
					if (!this.agent.state.isStreaming && !this.runActive) return;
					this.#fail("HARNESS", "run active with no provider call to answer");
					return;
				}
			}
			await this.#answer("done");
			await this.quiesce();
		}
		if (!this.failure && (this.openCall || this.runActive)) this.#fail("HARNESS", "no termination after 24 answers");
	}

	/** The closing explicit prompt every schedule ends with; it must end any standing hold. */
	async close(): Promise<void> {
		if (this.failure) return;
		if (this.#dispose) {
			// A disposed order ends sealed: no closing prompt, and its hold is not released.
			this.#note("close: the order disposed, so it has no closing prompt");
			if (!this.#dispose.settled) this.#fail("HARNESS", "the order ended with its dispose still pending");
			return;
		}
		this.#note("close");
		// An armed refusal that never fired belongs to the schedule's last move, not to the closing prompt.
		if (this.#armed === "cost-cap") cfgSessionMaxCost.override(this.session.settings, 1_000_000);
		this.#armed = undefined;
		this.#deferredArm = undefined;
		this.#stopHookArmed = false;
		this.#parkNext = false;
		this.#background("close prompt", this.#personPrompt("c01", `Closing prompt ${marker("c01")}`), ["c01"]);
		await this.quiesce();
		await this.settle();
		if (this.failure) return;
		if (this.expected.holding) this.#fail("SAFETY", "the closing explicit prompt left the hold standing");
	}

	/**
	 * Waits until the session is ready for the next move: quiet first (progress unchanged for 3
	 * `setImmediate` hops; more than 500 changing hops is HARNESS), then {@link readiness} decides. Pending work is waited
	 * for by its own settlement or the next progress, never on time; an idle session waits for one
	 * `session.waitForIdle()`, which only waits (agent-session.ts 11246-11268), raced against any boundary; an open run
	 * with neither a boundary nor anything pending is a LOST TRANSITION, and a wait past {@link STALL_MS} a STALL.
	 */
	async quiesce(): Promise<void> {
		this.#resolveBindings();
		let stable = 0;
		let last = -1;
		let idle: { progress: number; settled: boolean; wait: Promise<unknown> } | undefined;
		for (let hops = 0; ;) {
			if (stable >= 3) {
				const state = this.#readinessState(idle?.settled === true && idle.progress === this.progress);
				const decision = readiness(state);
				if (decision === "ready" || this.failure) break;
				if (decision === "lost") {
					this.#fail(
						"LOST",
						`LOST TRANSITION: run ${this.#runOrdinal} has no boundary and nothing pending ${this.#readinessSnapshot(state)}`,
					);
					return;
				}
				const waits: Promise<unknown>[] = [
					this.#nextProgress(),
					...this.#pendingWork.keys(),
					...[...this.#backgroundCalls].filter(call => !this.#claimedSince(call)).map(call => call.work),
				];
				if (this.#heldOp?.running) waits.push(this.#heldOp.running);
				if (state.disposing) waits.push(this.#dispose!.work);
				if (decision === "idle") {
					if (idle?.progress !== this.progress) {
						const entry = {
							progress: this.progress,
							settled: false,
							wait: Promise.resolve() as Promise<unknown>,
						};
						entry.wait = this.session.waitForIdle().then(
							() => {
								entry.settled = true;
							},
							(error: unknown) => {
								this.#note(`waitForIdle rejected: ${error instanceof Error ? error.message : String(error)}`);
								entry.settled = true;
							},
						);
						idle = entry;
					}
					waits.push(idle.wait);
				}
				if (!(await withinStallBound(Promise.race(waits)))) {
					this.#fail("STALL", `readiness waited past ${STALL_MS} ms ${this.#readinessSnapshot(state)}`);
					return;
				}
				stable = 0;
				hops = 0;
				continue;
			}
			const hop = Promise.withResolvers<void>();
			setImmediate(hop.resolve);
			await hop.promise;
			// The wait for a refusal report's write is bounded by the report's deadline, not by the hop count.
			if (this.#refusalReportsPending()) {
				stable = 0;
				continue;
			}
			if (++hops > 500) {
				this.#fail("HARNESS", "no quiescence after 500 hops");
				return;
			}
			if (this.progress === last) stable++;
			else {
				stable = 0;
				last = this.progress;
			}
		}
		this.#resolveBindings();
		if (!this.openCall && !this.runActive) this.#crossCheck();
	}

	#nextProgress(): Promise<void> {
		const next = Promise.withResolvers<void>();
		this.#progressWaiters.push(next.resolve);
		return next.promise;
	}

	#readinessState(idleSettled: boolean): ReadinessState {
		const held = this.#heldOp;
		return {
			runClaimed: this.runActive,
			openCall: this.openCall,
			parkedPass: this.#parkedPass !== undefined,
			parkedSide: held?.parked !== undefined,
			runPending: [...this.#pendingWork.values()],
			setupPending: [
				...[...this.#backgroundCalls].filter(call => !this.#claimedSince(call)).map(call => call.label),
				...(held && !held.parked ? [`held side operation ${held.id}`] : []),
			],
			redrawPending: this.#redrawSchedulers.map(scheduler =>
				scheduler.kind === "acceptance" ? `redraw of ${scheduler.request}` : "redraw of a chain repair",
			),
			idleSettled,
			disposing: this.#disposing(),
		};
	}

	/** A LOST or STALL failure's snapshot: the readiness state and what the run and the session show. */
	#readinessSnapshot(state: ReadinessState): string {
		const userEntries = this.session.sessionManager
			.getBranch()
			.filter(entry => isTranscriptEntry(entry) && isUserRequestEntry(entry))
			.map(entry => entry.id);
		return JSON.stringify({
			...state,
			run: this.#runOrdinal,
			openCalls: this.#calls.filter(call => !call.ended).map(call => call.request),
			agentStreaming: this.agent.state.isStreaming,
			savedUserEntries: userEntries,
			events: this.events.length,
			lastEvent: this.events.at(-1)?.type ?? null,
			progress: this.progress,
		});
	}

	// ---- checks ------------------------------------------------------------------------------------------------

	#apply(event: Event): void {
		this.progress++;
		if (this.failure) return;
		// A pending row binds before any other event; the binding's own events pass.
		if (!this.#resolving && this.#pendingBindings.length > 0) this.#resolveBindings();
		if (this.failure) return;
		if (event.type !== "input-settled" && event.type !== "entry-bound") this.#flushInputBatch();
		const op = this.#sideOp;
		if (
			this.#deferred &&
			((event.type === "model-call-start" && event.target === "side") ||
				((event.type === "payload-sent" || event.type === "take") &&
					op?.requests.some(request => request.id === event.request)))
		) {
			this.#deferred.push(event);
			return;
		}
		const drain = this.#drain;
		if (drain?.held) {
			if (event.type === "boundary-drain" || event.type === "boundary-build") {
				drain.held.push(event);
				return;
			}
			this.#releaseDrain(drain);
			if (this.failure) return;
		}
		this.events.push(event);
		this.#log?.(`  ${this.events.length}. ${JSON.stringify(event)}`);
		const before = this.expected;
		let result: Result;
		try {
			result = transition(before, event);
		} catch (error) {
			this.#fail("STRUCTURAL", `transition threw: ${error instanceof Error ? error.message : String(error)}`, true);
			return;
		}
		if (!result.ok) {
			let observable = true;
			try {
				observe(before, event);
			} catch {
				observable = false;
			}
			this.#fail(
				observable ? "SAFETY" : "STRUCTURAL",
				`rejected: ${result.reason ?? "<no reason>"}${this.#captureTag(before, event, result.reason)}${this.#pausedClaimTag(event, result.reason)}${this.#repeatedRecoveryTag(before, event, result.reason)}`,
				true,
			);
			return;
		}
		if (result.violations.length > 0) {
			const safety = result.violations.some(code => productChecks[code]);
			this.#fail(safety ? "SAFETY" : "MODEL", `violations: ${result.violations.join(",")}`, true);
			return;
		}
		const codes = checkObservation(before, event, result.state);
		if (codes.length > 0) {
			this.#fail("OBSERVATION", `checkObservation: ${codes.join(",")}`, true);
			return;
		}
		const projection = checkProjection(result.state);
		if (projection.length > 0) {
			this.#fail("PROJECTION", `checkProjection: ${projection.join(",")}`, true);
			return;
		}
		this.expected = result.state;
	}

	/**
	 * On older heads an edit's queue-drain pause does not stop the idle delivery of a queued yield notice: rewind's
	 * `#resetInFlight` opens the idle delivery window, whose checks skip the pause, and its turn claims the notice while
	 * the gate is up: a known product fault, which the model's `drainPaused` gate models as fixed.
	 */
	#pausedClaimTag(event: Event, reason: string | undefined): string {
		return reason === "Wake claim waits for scheduler release" && event.type === "claim"
			? " [claim during a paused drain]"
			: "";
	}

	/**
	 * On older heads the session emits `auto_retry_end` again for a failed turn it already marked recovered, when the
	 * next run or tool round ends, and the second mark is rejected: a known product fault.
	 */
	#repeatedRecoveryTag(before: State, event: Event, reason: string | undefined): string {
		return reason === "Retry recovery needs its earlier saved assistant record" &&
			event.type === "retry-recovered" &&
			before.conversation.records.some(record => record.id === event.record && record.recovery !== undefined)
			? " [repeated retry recovery]"
			: "";
	}

	/**
	 * The side capture holds input of the run's written but unaccepted requests (held additions, a released carry, or a
	 * refused or aborted request's input before agent_end): a known product fault, tagged when
	 * the side call passes without that input.
	 */
	#captureTag(before: State, event: Event, reason: string | undefined): string {
		if (
			reason !== "Side captured records differ from selected provider view" ||
			event.type !== "side-call" ||
			!event.recordContext
		)
			return "";
		const unaccepted = before.requests
			.filter(r => r.runId === before.run?.id && r.target !== "side" && r.status !== "accepted")
			.flatMap(r => r.ids);
		// The whole window's input, or only its held part: a plain written prompt stays in the capture.
		const held = unaccepted.filter(id => {
			const item = before.items.find(candidate => candidate.id === id);
			const fate = item?.fate.tag === "reserved" ? item.fate.from : item?.fate;
			return fate !== undefined && "hold" in fate && fate.hold !== null;
		});
		for (const dropped of [unaccepted, held]) {
			const kept = event.recordContext.filter(id => !dropped.includes(id));
			if (kept.length < event.recordContext.length && transition(before, { ...event, recordContext: kept }).ok)
				return " [side capture of unaccepted written input]";
		}
		return "";
	}

	/**
	 * The session's `transcript_rewritten` (agent-session-events.ts), delivered to subscribers before
	 * `#emitSessionEvent`'s first await (agent-session.ts 6075-6079), so the function that emitted it is on the stack
	 * ({@link REWRITE_SOURCES}). The deferred redraw is `transcript-redrawn{scheduler, request?, restorations,
	 * chainRepairs}`: its window is the schedulers logged since the previous redraw, the first of
	 * which scheduled it, and the store it runs in must agree with that first one (an acceptance's request, or none for
	 * a chain repair). The other sources are a reply's save recording moved input and a record leaving the transcript,
	 * which no message event shows. Each time the persisted file is read again against the model's chronological records
	 * ({@link #checkRecords}); the transcript's record order goes to the notes, since the model keeps no output order for
	 * the live view.
	 */
	#onTranscriptRewritten(): void {
		this.progress++;
		const frames = productFrames();
		const at = frames.findIndex(frame => frame.name === "#emitSessionEvent");
		const emitter = at < 0 ? undefined : frames[at + 1]?.name;
		if (emitter === undefined || !REWRITE_SOURCES.has(emitter)) {
			this.#fail("HARNESS", `transcript_rewritten from no known source: ${chainOf(frames)}`);
			return;
		}
		if (emitter === REDRAW) {
			const schedulers = this.#redrawSchedulers.splice(0);
			const chainRepairs = this.#chainRepairsSinceRedraw;
			this.#chainRepairsSinceRedraw = 0;
			const [first] = schedulers;
			const store = acceptScope.getStore();
			if (first === undefined) {
				this.#fail("HARNESS", `a deferred redraw with no scheduler since the previous one: ${chainOf(frames)}`);
				return;
			}
			if (first.kind === "acceptance" ? store !== first.request : store !== undefined) {
				this.#fail(
					"HARNESS",
					`the deferred redraw runs in store ${store}, its first scheduler is ${first.kind === "acceptance" ? `the acceptance of ${first.request}` : "a chain repair"}`,
				);
				return;
			}
			const restorations = schedulers.flatMap(scheduler =>
				scheduler.kind === "acceptance" ? [scheduler.request] : [],
			);
			if (schedulers.length - restorations.length !== chainRepairs) {
				this.#fail(
					"HARNESS",
					`the deferred redraw's window holds ${schedulers.length - restorations.length} chain repairs, ${chainRepairs} chain-repaired were reported`,
				);
				return;
			}
			this.redraws.push(
				first.kind === "acceptance" ? { scheduler: first.kind, request: first.request } : { scheduler: first.kind },
			);
			this.#apply({
				type: "transcript-redrawn",
				scheduler: first.kind,
				...(first.kind === "acceptance" ? { request: first.request } : {}),
				restorations,
				chainRepairs,
			} as Event);
		}
		this.#note(`transcript_rewritten: transcript [${this.#recordPath(this.agent.state.messages).join(",")}]`);
		this.#checkRecords("at transcript_rewritten");
	}

	/**
	 * The restoration's commit, its `agent.replaceMessages` call:
	 * `acceptance-restored{request, ids, saved}`, the request the acceptance's store names, the records the splice
	 * inserted or moved ({@link restoredIds}), and those the restoration saved. Each saved record is among them, or is
	 * already in place and was not saved before. It schedules the deferred redraw. A restoration
	 * that saves and splices nothing calls nothing the adapter sees.
	 */
	#onAcceptanceRestored(before: readonly string[], after: readonly string[]): void {
		this.progress++;
		this.#resolveBindings();
		const saved = this.#restorationSaves.splice(0);
		const request = acceptScope.getStore();
		if (request === undefined) {
			this.#fail("HARNESS", "a run-chain restoration committed outside its acceptance's store");
			return;
		}
		const ids = restoredIds(before, after);
		const savedBefore = (id: string): boolean =>
			this.events.some(event => {
				const save = event as { type: string; id?: string; restoredFor?: string };
				return save.type === "record-saved" && save.id === id && save.restoredFor !== request;
			});
		const outside = saved.filter(id => !ids.includes(id) && (!after.includes(id) || savedBefore(id)));
		if (outside.length > 0) {
			this.#fail("HARNESS", `restoration saved [${outside.join(",")}] outside what it restored [${ids.join(",")}]`);
			return;
		}
		this.restorations.push({ request, ids });
		this.#redrawSchedulers.push({ kind: "acceptance", request });
		this.#apply({ type: "acceptance-restored", request, ids, saved } as Event);
	}

	/**
	 * A chain repair's transcript commit (`#recordInRunChain`'s `agent.replaceMessages`, agent-session.ts 6861):
	 * `chain-repaired{ids}`, the records it put back or moved ({@link restoredIds}), with no request, an empty
	 * list included. It schedules the deferred redraw (6862).
	 */
	#onChainRepaired(before: readonly string[], after: readonly string[]): void {
		this.progress++;
		this.#resolveBindings();
		this.#redrawSchedulers.push({ kind: "run-chain" });
		this.#chainRepairsSinceRedraw++;
		this.#apply({ type: "chain-repaired", ids: restoredIds(before, after) } as Event);
	}

	/**
	 * The persisted file's records against the model's chronological records (`conversation.chronologicalRecords`:
	 * every saved record on the physical chain, summarized and rebuild-dropped ones included). The file side is the
	 * whole chain root to leaf in file order ({@link #branchJournal}), each row
	 * named by the logical record its append bound, the identity the model's list keeps (a record a switch reloaded
	 * under a fresh ID is still named by its row's binding). The selection is compared only where the product shows its
	 * rebuilt view, in the reset reports.
	 */
	#checkRecords(where: string): void {
		if (this.failure) return;
		const rows = this.#branchJournal();
		if (!rows) return;
		const records = rows.flatMap(row => (row.binding && row.binding !== "pending" ? [row.binding.id] : []));
		const chronological = this.expected.conversation.chronologicalRecords ?? [];
		if (JSON.stringify(records) !== JSON.stringify(chronological))
			this.#fail(
				"SEAM",
				`persisted records [${records.join(",")}] != model chronological [${chronological.join(",")}] ${where}`,
			);
	}

	/**
	 * Product state against model state, outside any open request. The persisted session branch is the chronological
	 * transcript (the model's `transcript`, and with its replies and tool results the model's selected records); the
	 * Agent's messages are the provider view (the model's `providerHistory`: after a compaction, the summary, the kept
	 * tail and later records, and the live plan or vibe copies).
	 */
	#crossCheck(): void {
		if (this.failure) return;
		const transcript = this.#branchMarkers();
		const modelTranscript = this.expected.transcript;
		if (JSON.stringify(transcript) !== JSON.stringify(modelTranscript)) {
			this.#fail(
				"SEAM",
				`transcript [${transcript.join(",")}] != model [${modelTranscript.join(",")}]${this.#errorAfterMoveTag(transcript, modelTranscript)}`,
			);
			return;
		}
		this.#checkRecords("at rest");
		if (this.failure) return;
		const view = this.#markers(this.agent.state.messages);
		const modelView = this.expected.providerHistory;
		if (JSON.stringify(view) !== JSON.stringify(modelView)) {
			this.#fail("SEAM", `provider view [${view.join(",")}] != model provider history [${modelView.join(",")}]`);
			return;
		}
		for (const [lane, queue] of [
			["steer", this.agent.peekSteeringQueue()],
			["followUp", this.agent.peekFollowUpQueue()],
		] as const) {
			const product = messageMarkers(queue);
			const model = this.expected.queues[lane];
			if (JSON.stringify(product) !== JSON.stringify(model)) {
				this.#fail("SEAM", `${lane} queue [${product.join(",")}] != model [${model.join(",")}]`);
				return;
			}
		}
		if (this.agent.refusalGeneration + this.#sessionRefusals !== this.expected.generation) {
			this.#fail(
				"SEAM",
				`agent refusal generation ${this.agent.refusalGeneration} + session refusals ${this.#sessionRefusals} != model generation ${this.expected.generation}`,
			);
		}
	}

	/** Persisted entries of the session branch after its last reset boundary. */
	#branchEntries(): SessionEntry[] {
		const entries = this.session.sessionManager.getBranch();
		return entries.slice(entries.findLastIndex(entry => entry.type === "reset_boundary") + 1);
	}

	/**
	 * Item IDs of the persisted session branch after its last reset boundary, in entry order, less the records the last
	 * rebuild left out ({@link #rebuildDropped}).
	 */
	#branchMarkers(): string[] {
		return this.#markers(this.#entryMessages(this.#branchEntries())).filter(id => !this.#rebuildDropped.has(id));
	}

	/** The persisted session branch after its last reset boundary as records ({@link #recordPath}), as the markers. */
	#branchRecords(): string[] {
		return this.#recordPath(this.#entryMessages(this.#branchEntries())).filter(id => !this.#rebuildDropped.has(id));
	}

	/**
	 * What another session file saved, as records: its entries in file order (a session the adapter left has one linear
	 * branch at the default bound); none when the file was never written.
	 */
	#savedRecords(file: string): string[] {
		if (!fs.existsSync(file)) return [];
		const entries = fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as SessionEntry);
		return this.#recordPath(this.#entryMessages(entries));
	}

	/** The messages persisted entries record: messages, custom messages, compaction and branch summaries. */
	#entryMessages(entries: readonly SessionEntry[]): { role: string }[] {
		return entries.flatMap<{ role: string; content?: unknown; summary?: unknown }>(entry => {
			if (entry.type === "message") return [entry.message];
			if (entry.type === "custom_message") return [{ role: "custom", content: entry.content }];
			if (entry.type === "compaction") return [{ role: "compactionSummary", summary: entry.summary }];
			if (entry.type === "branch_summary") return [{ role: "branchSummary", summary: entry.summary }];
			return [];
		});
	}

	#note(line: string): void {
		this.notes.push(line);
		this.#log?.(line);
	}

	#fail(kind: FailureClass, detail: string, atEvent = false): void {
		if (this.failure) return;
		this.failure = { class: kind, detail, ...(atEvent ? { event: this.events.length - 1 } : {}) };
	}

	/** The full counterexample: moves, every applied event in order, the failing one marked. */
	report(): string {
		const drain = this.failure && this.#drainLabel();
		const lines = [
			`${this.failure?.class ?? "PASS"} ${this.failure?.detail ?? ""}${drain ? ` [${drain}]` : ""}`.trim(),
			"moves:",
		];
		this.moves.forEach((move, index) => lines.push(`  ${index + 1}. ${moveLabel(move)}`));
		lines.push("events:");
		this.events.forEach((event, index) =>
			lines.push(`  ${index === this.failure?.event ? ">>" : "  "}${index + 1}. ${JSON.stringify(event)}`),
		);
		lines.push(
			`product: transcript [${this.#markers(this.agent.state.messages).join(",")}] persisted records [${this.#branchRecords().join(",")}] steer [${messageMarkers(this.agent.peekSteeringQueue()).join(",")}] followUp [${messageMarkers(this.agent.peekFollowUpQueue()).join(",")}] refusalGeneration ${this.agent.refusalGeneration}`,
		);
		lines.push(
			`model: generation ${this.expected.generation} holding ${this.expected.holding} transcript [${this.expected.transcript.join(",")}] selected [${this.expected.conversation.selected.join(",")}] pendingWithhold [${this.expected.pendingWithhold.join(",")}]`,
		);
		lines.push("notes:", ...this.notes.map(note => `  ${note}`));
		return lines.join("\n");
	}
}
