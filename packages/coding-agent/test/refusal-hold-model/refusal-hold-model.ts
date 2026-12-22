import { persistenceReason, redrawDomainReason } from "./persistence-order";
import { disposalReason, applyDisposal, type DisposeEvent, type DisposeState } from "./disposal";
import { usageReason } from "./usage-provenance";
import { chainRepairReason, type ChainRepairedEvent } from "./chain-repair";
import { inputContextReason } from "./input-context";
import {
	acceptanceRestorationReason,
	type AcceptanceRestoredEvent,
	type TranscriptRedrawnEvent,
} from "./acceptance-restoration";
import { autoContinueReason, type AutoContinueDropped } from "./auto-continue";
import { withholdReason } from "./refused-records";
import { noStartRetryReason, retryContext } from "./no-start-retry";
import { bindingReason, type EntryBoundEvent } from "./entry-binding";
import { movedInputReason } from "./moved-input";
import { chronologyReason } from "./physical-chronology";
import { emittedReason, type InputEmittedEvent } from "./input-emitted";
import { acceptedEmissionReason } from "./accepted-emission";
import { appendReason, type EntryAppendedEvent, type AppendedEntry } from "./rewind-history";
import { interruptReason, syncInterrupt, type TurnSettlementEvent } from "./interrupt-state";
import { drivenCallReason, syncDrivenCalls, type DrivenCallStartEvent } from "./driven-calls";
import { sideInputHeld } from "./side-held";
import { journalReason, syncJournal } from "./journal-entries";
import { rewindReason, syncRewind, type RewindEvent } from "./rewind-lifecycle";
import { classifierReason } from "./classifier-results";
import { callEvidenceReason, type CallEndEvent } from "./call-evidence";
import { applySavedInput } from "./saved-input";
import { abortImmediate, abortPhaseReason, type AbortRequestedEvent, type AbortCompletedEvent } from "./abort-phase";
import {
	retryRecoveredReason,
	retryScheduledReason,
	payloadRecords,
	type RetryRecoveredEvent,
	type RetryScheduledEvent,
} from "./provider-records";
import { terminalReason, type TerminalEvent } from "./terminal-records";
import {
	inputSettlementReason,
	pendingEmissionReason,
	applyInputSettlement,
	type InputSettledEvent,
} from "./input-settlement";
import { plannedRecordContext, recordContextReason } from "./request-records";
import {
	applyRunDerived,
	runDerivedReason,
	runDerivedUseReason,
	isRunDerived,
	type RunDerivedEvent,
} from "./run-derived";
import {
	initialConversation,
	recordSavedReason,
	type RecordSavedEvent,
	syncConversation,
	toolRecordReason,
	toolContextReason,
	type ToolContextEvent,
	conversationResetReason,
	chainPruneReason,
	summarizedRecordReason,
	type ChainPruneEvent,
	type ConversationRecords,
	type ToolRecordEvent,
} from "./conversation-records";
import { providerOnlyMode, activeProviderModes, modeCustody, projectProviderModes } from "./provider-mode";
import { sideAbortSelected } from "./side-abort";
import { applyWithdrawalStop, withdrawalStopReason } from "./withdrawal-stop";
import { applyWritten, writtenReason, type WrittenEvent } from "./request-written";
import { publishedSideHistory } from "./side-publication";
import { applyReply, replyReason, type ReplyEvent } from "./reply-record";
import {
	applyHidden,
	hiddenReason,
	hiddenClaimNeedsTake,
	syncHidden,
	type HiddenEvent,
	type HiddenRecord,
} from "./hidden-next-turn";
import { sideResetEffect, sideResetBlocked } from "./side-reset";
import {
	sideCreationReason,
	sideStartReason,
	compactionComplete,
	ephemeralInput,
	ephemeralRecords,
	type CompactionScope,
	type SideStream,
} from "./side-context";
import { setupResumed } from "./setup-resume";
import { entrySetupGuard } from "./setup-entry";
import { setupCancellation, type SetupGuard } from "./setup-cancellation";
import { cancelledSetupEvent } from "./cancelled-setup";
import { auditTransition } from "./agreement-audit";
import { providerForms, applyRewrite, rewriteReason, type HistoryRewrite, type RewriteEvent } from "./history-rewrite";
import {
	applyTtsrSource,
	ttsrSourceReason,
	initialTtsrSources,
	type TtsrSources,
	type TtsrSourceEvent,
} from "./ttsr-sources";
import { rolloverReplay, type RolloverShape } from "./rollover-projection";
import { initialTransport, applyTransport, transportReason, type TransportEvidence } from "./transport-observation";
import {
	applyInput,
	inputReason,
	inputRouteReason,
	type InputEvent,
	type InputForm,
	type Submission,
	type FormObservation,
} from "./input-contract";
import {
	applySession,
	sessionInitial,
	sessionReason,
	applyReset,
	resetReason,
	resetIsLive,
	resetPreserves,
	type SessionEvent,
	type SessionIdentity,
} from "./session-transitions";
import {
	applyTtsr,
	ttsrReason,
	settleTtsr,
	initialTtsr,
	type TtsrEvent,
	type TtsrReservations,
} from "./ttsr-reservations";
import { applyWake, wakeReason, initialWake, type WakeEvent, type WakeControls } from "./wake-controls";
import { applyBoundary, boundaryReason, type BoundaryEvent, type BoundaryDrain, type Producer } from "./boundary-drain";
import { captureCarry, carriedSurvivors, restoreCarryPositions, type CarryBatch } from "./carry-sources";
import { applySpecial, specialReason, buildYield, type SpecialEvent, type YieldOutcome } from "./special-operations";
import {
	claimIds,
	deliverableBatch,
	heldAdditions,
	preparationLane,
	type PreparationMode,
	type PreparationGrouping,
} from "./preparation";
import { selectQueueCall, peek, type QueueCall, type QueueEffects } from "./operations";
import { projectEntries, checkProjection, type HistoryEntry } from "./entry-history";
import { isHiddenCompanion } from "./queue-shape";
import { checkObservation } from "./observation-checks";
import { publicationIds, publicationReason } from "./side-publication";
// A single Fate writer keeps queue custody and authority from diverging.
export type EntryKind = "explicit" | "own" | "automatic";
export type Role = "input" | "control" | "side";
export type ContentClass = "user" | "developer" | "custom";
export type InputSource =
	| "direct"
	| "custom-message"
	| "eval-guide"
	| "irc-peer"
	| "extension-aside"
	| "person-aside"
	| "user-wake"
	| "session-stop-continuation"
	| "hidden-context";
export const recordRoutes = [
	"idle-yield",
	"prompt-idle",
	"stranded-plan",
	"stranded-interrupt",
	"advisor-preserve",
	"user-wake-error",
	"user-wake-cancel",
	"custom-next-turn",
	"custom-aside-plan",
	"custom-aside-interrupt",
	"custom-record",
	"abort-stranded",
	"plan-peer",
	"dispose-irc",
	"disposed-wake",
] as const;
export type RecordRoute = (typeof recordRoutes)[number];
export type Queue = "steer" | "followUp" | "interrupt" | "aside" | "deferredWake" | "idleWake" | "nextTurn" | "yield";
export const queues: Queue[] = [
	"steer",
	"followUp",
	"interrupt",
	"aside",
	"deferredWake",
	"idleWake",
	"nextTurn",
	"yield",
];
export const refusalSources = [
	"live-run",
	"usage-preflight",
	"admission",
	"dispatch",
	"dequeue-before-run",
	"dequeue-during-run",
	"queued-preparation",
	"cost-cap",
	"memory",
] as const;
export const sideKinds = [
	"compaction",
	"branch-summary",
	"ephemeral-turn",
	"cache-warm",
	"advisor",
	"ttsr-judge",
	"setup",
	"dispose-closing",
] as const;
export const derivedKinds = [
	"attachment",
	"keyword",
	"mode",
	"prelude",
	"memory-recall",
	"step-notice",
	"delivery-guide",
	"ttsr-injection",
	"advisor-card",
	"checkpoint",
	"wrap-up",
	"branch-summary",
	"btw-answer",
] as const;
export type SideKind = (typeof sideKinds)[number];
export type RefusalSource = (typeof refusalSources)[number];
export interface Origin {
	queue: Queue;
	kind: string | null;
	index: number;
}
export interface Provenance {
	placement?: "preparation" | "turn";
	directSetup?: boolean;
	owner: string;
	operation: string | null;
	kind: (typeof derivedKinds)[number];
	expiry: "drop" | "hold" | "record";
}
export type Custody =
	| { type: "provider-mode"; order: number; next: string | null }
	| { type: "producer"; source: Producer; order: number }
	| { type: "entered" }
	| { type: "queue"; queue: Queue; order: number }
	| { type: "claim"; operation: string; queue: Queue; order: number; owner: string; runId: number | null }
	| {
			type: "delivery";
			member: "original" | "held-addition";
			sequence: number;
			sent: boolean;
			operation: string;
			owner: string;
			runId: number | null;
			order: number;
			queue: "steer" | "followUp";
	  }
	| { type: "live"; operation: string; runId: number; order: number; sent?: boolean }
	| { type: "drain"; operation: string; order: number }
	| { type: "boundary"; operation: string; runId: number; order: number }
	| { type: "extracted"; operation: string; order: number }
	| { type: "irc-held"; lane: "interrupt" | "aside"; order: number }
	| { type: "parked"; operation: string; order: number }
	| { type: "irc-taken"; operation: string; lane: "interrupt" | "aside"; order: number }
	| { type: "irc-snapshot"; operation: string; order: number }
	| { type: "yield-built" | "yield-settled"; operation: string; order: number }
	| { type: "suppressed" | "host-return"; runId: number; order: number };
export interface OpenFate {
	removedDirect?: boolean;
	setupGuard?: SetupGuard;
	triggerTurn?: boolean;
	wakeRecord?: boolean;
	producer?: { source: Producer; order: number };
	carry?: { batch: string; source: Custody };
	tag: "entry" | "automatic" | "derived" | "held";
	phase: "setup" | "ready" | "cancelled-setup" | "possibly-cancelled-setup";
	transcript: number;
	origin: Origin | null;
	hold: number | null;
	reentry: boolean;
	custody: Custody;
	unaccepted?: "discard" | "detach";
	keptAfterWithdrawal?: boolean;
	interruptMark?: boolean;
	lease?: "live" | "active";
}
export interface HistoryFate {
	snapshotRun?: number;
	parked?: { id: string; file: string };
	tag: "history";
	transcript: number;
	source: "entry" | "automatic" | "derived" | "held";
	lease: "live" | "spent" | "refused" | "withheld";
	hold: number | null;
	withdrawal: number | null;
}
export type Fate =
	| OpenFate
	| HistoryFate
	| {
			tag: "reserved";
			request: string;
			from: OpenFate | HistoryFate;
			refusal: number | null;
			unaccepted?: "discard" | "detach";
	  }
	| { tag: "spent"; transcript: number }
	| { tag: "vanished"; transcript: number; reason: string; discardedHistory?: HistoryFate };
export interface Item {
	runOwner?: number;
	runDerivedKind?: RunDerivedEvent["kind"];
	rollover?: RolloverShape;
	form?: InputForm;
	submission?: Submission;
	queueStamp: number | null;
	peer: boolean;
	receipt: boolean;
	receiptState: "none" | "pending" | "resolved" | "rejected";
	yieldOutside: boolean;
	skipIdle: boolean;
	id: string;
	recordId: string;
	rawText: string;
	chipText: string;
	customType: string | null;
	originKind: EntryKind;
	role: Role;
	entryGeneration: number;
	content: ContentClass;
	source: InputSource;
	attribution: "user" | "agent" | null;
	display: boolean;
	provenance: Provenance | null;
	fate: Fate;
	deliveries: number;
	carriedCount: number;
	recorded: boolean;
	touchedGenerations: number[];
}
interface Stamp {
	id: string;
	authority: EntryKind | "none";
	entryGeneration: number;
	valid: boolean;
}
export interface Run {
	detached?: boolean;
	handedBack?: string[];
	context?: string[];
	client?: boolean;
	id: number;
	exists: boolean;
	streaming: boolean;
	refused: boolean;
	roots: string[];
	controls: string[];
	authority: Stamp[];
	pending: string | null;
	prepared: string[];
	boundary: string[];
	endingInputs: string[] | null;
	deferred: { owner: string; ids: string[] }[];
}
export interface SideOperation {
	call?: string;
	closingSource?: "hindsight-retain" | "hindsight-remainder" | "mnemopi" | "sharpshooter" | "autolearn-drain";
	startedDisposed?: boolean;
	retrospective?: boolean;
	summaryAbort?: "cancelled" | "disposed";
	summaryClosed?: boolean;
	recordContext?: string[];
	ownerScope?: "setup" | "run";
	compaction?: CompactionScope;
	compactionInput?: string[];
	branch?: string[];
	compactionRoute?: "direct" | "speculative";
	compactionOwner?: "manual" | "automatic";
	discardOutput?: boolean;
	sessionInvalidated?: boolean;
	possiblySessionInvalidated?: boolean;
	possiblyDiscardOutput?: boolean;
	context?: string[];
	roundPhase: "between" | "in-flight" | "finished";
	multiRound?: boolean;
	rounds?: number;
	id: string;
	kind: SideKind;
	owner: string | null;
	status: "pending" | "sent" | "cancelled" | "refused";
	refusalGeneration: number | null;
}
interface Marker {
	id: string;
	heldGeneration: number | null;
	carriedBefore: number;
	role: Role;
	ready: boolean;
	content: ContentClass;
	liveFits: boolean;
	derivedValid: boolean | null;
	inPlace: boolean;
}
interface InputOrigin {
	id: string;
	queue: Queue | null;
	queueKind: string | null;
	index: number;
}
export type EndOutcome = "refused" | "stopped" | "failed" | "gated";
export interface Request {
	sessionId?: string;
	startedDisposed?: boolean;
	disposeOwner?: string;
	classifierToolCalls?: string[];
	recordContext?: string[];
	staleToolResults?: string[];
	includeInterruptedThinking?: boolean;
	stream?: SideStream;
	previousSummary?: string;
	contextOverflow?: boolean;
	forms: FormObservation[];
	transport?: TransportEvidence;
	wire: string[][];
	id: string;
	target: "run" | "side" | "live";
	sideId?: string;
	runId: number | null;
	ids: string[];
	context: string[];
	controls: string[];
	hold: boolean;
	transcriptGeneration: number;
	viewGeneration: number;
	authority: Stamp[];
	owners: Stamp[];
	markers: Marker[];
	inputOrigins: InputOrigin[];
	eligible: { id: string; heldGeneration: number }[];
	deferHeld: boolean;
	deferredOwners: { owner: Stamp; ids: string[] }[];
	ownGenerations: number[];
	status: "started" | "accepted" | EndOutcome;
	refusalGeneration: number | null;
	resends: number;
	refusalHolds: { id: string; generation: number }[];
	abortedBeforeStart: boolean;
	settled: boolean;
}
interface Proof {
	settlingRun?: number;
	idleYieldFold?: string[];
	queueEffects?: QueueEffects;
	request?: string;
	fold?: string[];
	acceptance?: string;
	resend?: boolean;
	history?: { before: string[]; mode: "append" | "withhold" | "reset"; removed: string[]; retained?: string[] };
	actual?: { request: string; context: string[] | null };
	carryover?: string[];
	terminal?: { id: string; fate: Fate }[];
	foldBefore?: { id: string; transcript: number; reentry: boolean }[];
}
export interface State {
	disposal?: DisposeState;
	abortBarrier?: {
		runId: number | null;
		phase: "call" | "loop" | "tail";
		target: "run" | "all";
		cause?: "session-abort";
		userInterrupt?: boolean;
	};
	conversation: ConversationRecords;
	hiddenNextTurn: HiddenRecord[];
	hiddenScheduled: boolean;
	historyRewrites: HistoryRewrite[];
	ttsrSources: TtsrSources;
	session: SessionIdentity;
	nextTurnEpoch: number;
	ttsr: TtsrReservations;
	wake: WakeControls;
	boundaryDrains: BoundaryDrain[];
	yieldRegistry: { id: string; kind: string; outside: boolean; skipIdle: boolean; active: boolean }[];
	carryBatches: CarryBatch[];
	nextQueueStamp: number;
	yieldKinds: string[];
	nextDelivery: number;
	ircTakes: { id: string; ids: string[]; restored: string[]; before: string[]; carrier: string }[];
	ircSnapshots: { id: string; entries: { id: string; fate: Fate }[]; restored: boolean }[];
	yieldDeliveries: {
		id: string;
		mode: "idle" | "held";
		ids: string[];
		carrier?: string;
		status: "open" | "commit" | "discard" | "restore" | "restore-receiptless" | "failed";
	}[];
	preparations: {
		id: string;
		queue: "steer" | "followUp";
		owner: string;
		runId: number | null;
		status: "claimed" | "committed" | "released";
	}[];
	continuations: { id: string; status: "preparing" | "adopted" | "cancelled" | "ended"; runId: number | null }[];
	generation: number;
	holding: boolean;
	disposed: boolean;
	nextRunId: number;
	transcriptGeneration: number;
	items: Item[];
	queues: Record<Queue, string[]>;
	transcript: string[];
	pendingWithhold: string[];
	abortStranded: string[];
	interruptWithdrawn: string[];
	entryHistory: HistoryEntry[];
	chronologicalEntryHistory?: HistoryEntry[];
	historyArchive: HistoryEntry[];
	providerHistory: string[];
	drains: {
		id: string;
		queue: "aside" | "interrupt" | "irc" | "yield";
		members: string[];
		built: string[];
		complete: boolean;
	}[];
	run: Run | null;
	sides: SideOperation[];
	requests: Request[];
	proof: Proof;
}
export interface Start {
	recordContext?: string[];
	staleToolResults?: string[];
	includeInterruptedThinking?: boolean;
	stream?: SideStream;
	previousSummary?: string;
	id: string;
	target: "run" | "side" | "live";
	ids: string[];
	context: string[];
	sideId?: string;
	deferHeld?: boolean;
	observeTransport?: boolean;
	startedDisposed?: boolean;
}
export type Event =
	| DisposeEvent
	| RetryRecoveredEvent
	| AcceptanceRestoredEvent
	| TranscriptRedrawnEvent
	| ChainRepairedEvent
	| AutoContinueDropped
	| RewindEvent
	| CallEndEvent
	| DrivenCallStartEvent
	| TurnSettlementEvent
	| EntryAppendedEvent
	| EntryBoundEvent
	| InputEmittedEvent
	| AbortRequestedEvent
	| AbortCompletedEvent
	| TerminalEvent
	| InputSettledEvent
	| RecordSavedEvent
	| RetryScheduledEvent
	| RunDerivedEvent
	| WrittenEvent
	| ReplyEvent
	| ToolRecordEvent
	| ToolContextEvent
	| ChainPruneEvent
	| HiddenEvent
	| SessionEvent
	| InputEvent
	| TtsrSourceEvent
	| RewriteEvent
	| TtsrEvent
	| WakeEvent
	| BoundaryEvent
	| SpecialEvent
	| { type: "queue-operation"; call: QueueCall; actual?: QueueEffects }
	| {
			type: "prepare-claim";
			id: string;
			queue: "steer" | "followUp";
			continuation?: string;
			mode?: PreparationMode;
			grouping?: PreparationGrouping;
	  }
	| { type: "prepare-release"; claim: string }
	| { type: "continuation-end"; id: string }
	| { type: "prepare-live"; ids: string[]; mode?: PreparationMode; grouping?: PreparationGrouping }
	| { type: "live-decline"; request?: string }
	| { type: "prepare-deferred-live"; ids: string[]; carried?: string[]; yieldOutcomes?: YieldOutcome[] }
	| { type: "drain-begin"; id: string; queue: "aside" | "interrupt" | "irc" | "yield"; keepPeerMessages?: boolean }
	| { type: "drain-build"; drain: string; count: number; outcomes?: YieldOutcome[] }
	| { type: "drain-complete"; drain: string; actual?: string[] }
	| { type: "resolve-interrupt"; outcomes: { id: string; outcome: "record" | "followUp" | "held" | "preserve" }[] }
	| {
			type: "entry";
			setupGuard?: SetupGuard;
			triggerTurn?: boolean;
			id: string;
			call?: string;
			kind: EntryKind | "auto-continue";
			trigger?: "compaction" | "interrupted-resume";
			driven?: boolean;
			authority?: "none";
			role?: Role;
			parent?: string;
			content?: ContentClass;
			source?: InputSource;
			attribution?: "user" | "agent";
			display?: boolean;
			hiddenCompanion?: boolean;
			rawText?: string;
			chipText?: string;
			customType?: string;
			peer?: boolean;
			receipt?: boolean;
			yieldOutside?: boolean;
			skipIdle?: boolean;
			rollover?: RolloverShape;
			form?: InputForm;
			submission?: { api: Submission["api"]; throwOnDrop?: boolean; normalForm: InputForm; followUps?: boolean };
	  }
	| {
			type: "derived";
			id: string;
			owner: string;
			producer?: string;
			kind: (typeof derivedKinds)[number];
			customType?: string;
			display: boolean;
			content?: ContentClass;
			expiry: Provenance["expiry"];
	  }
	| { type: "ready"; ids: string[]; forms?: FormObservation[] }
	| {
			type: "enqueue";
			id: string;
			queue: Queue;
			kind?: string;
			queuedForm?: InputForm;
			admitted?: boolean;
			requireClient?: boolean;
	  }
	| {
			type: "claim";
			ids: string[];
			continuation?: string;
			controls?: string[];
			client?: boolean;
			admitted?: boolean;
			outcome?: "busy";
	  }
	| {
			type: "prepare-batch";
			ids: string[];
			queue?: "steer" | "followUp";
			claim?: string;
			carried?: string[];
			continuation?: string;
			mode?: PreparationMode;
			grouping?: PreparationGrouping;
			heldOnly?: boolean;
			yieldOutcomes?: YieldOutcome[];
	  }
	| { type: "prepare-boundary"; ids: string[]; outcome?: "unbuilt" }
	| {
			type: "compact-history";
			sideId: string;
			call?: string;
			archived?: string[];
			summary: string;
			summarized: string[];
			recordSummarized?: string[];
			recordKept?: string[];
			kept: string[];
			coveredThrough?: string;
			rollover?: string;
			replayBudget?: number;
			nativeReplacement?: boolean;
	  }
	| { type: "refused-batch-withhold"; ids: string[] }
	| ({ type: "model-call-start" } & Start)
	| { type: "take"; request: string; context?: string[] }
	| { type: "live-accept"; request: string; context: string[] }
	| {
			type: "payload-sent";
			request: string;
			context: string[];
			forms?: FormObservation[];
			phase?: "attempt" | "dispatch" | "payload";
			admitted?: boolean;
	  }
	| { type: "resend"; request: string }
	| {
			type: "fold";
			ids: string[];
			disposition: "record" | "observe" | "withdraw";
			route?: RecordRoute | string;
			call?: string;
			queue?: Queue;
			keep?: string[];
			selected?: string[];
			kind?: string;
	  }
	| {
			type: "refusal";
			kind: "classifier" | "terminal";
			id?: string;
			source: RefusalSource;
			target: "run" | "claim" | "side" | "none";
			preparation?: string;
			request?: string;
			classifierToolCalls?: string[];
			sideId?: string;
			accepted?: boolean;
	  }
	| { type: "run-end"; outcome?: "refused" | "aborted" }
	| {
			type: "abort";
			target?: "run" | "sides" | "all";
			sideIds?: string[];
			cause?: "session-abort";
			drop?: string[];
			preserveCompaction?: boolean;
	  }
	| { type: "abort-queues"; cause: "session-abort" | "user-interrupt"; ids: string[] }
	| { type: "abort-stranded"; ids: string[]; outcome: "record" | "followUp" | "held" }
	| { type: "request-stop"; request: string }
	| {
			type: "request-end";
			request: string;
			outcome: EndOutcome;
			contextOverflow?: boolean;
			noStartRetry?: boolean;
			stopCause?: "hold";
	  }
	| {
			type: "turn-end-before-permission";
			ids: string[];
			outcome: "failed" | "gated";
			recorded: string[];
			stopCause?: "hold" | "withdrawn";
	  }
	| {
			type: "transcript-reset";
			kind: "new" | "switch" | "branch" | "navigate-tree" | "btw" | "dispose" | "rewind" | "conversation";
			keep: string[];
			history: string[];
			target?: string;
			targetEntry?: string;
			recordHistory?: string[];
			historyEntries?: string[];
			branchEntries?: AppendedEntry[];
			inFlightToolCallIds?: string[];
			sessionId?: string;
			sessionFile?: string;
			rollback?: boolean;
			load?: { id: string; from: string; entry?: string }[];
			publish?: { sideId: string; ids: string[] };
			call?: string;
	  }
	| {
			type: "side-call";
			id: string;
			kind: SideKind;
			call?: string;
			closingSource?: SideOperation["closingSource"];
			startedDisposed?: boolean;
			recordContext?: string[];
			compaction?: CompactionScope;
			branch?: string[];
			cacheRequest?: string;
			owner?: string;
			compactionRoute?: "direct" | "speculative";
			compactionOwner?: "manual" | "automatic";
			multiRound?: boolean;
			phase?: "scope" | "finish" | "session-changed" | "disposed" | "cancelled";
			message?: string;
	  };
export interface Result {
	ok: boolean;
	state: State;
	violations: string[];
	reason?: string;
}
export interface Observation extends Item {
	hiddenCompanion: boolean;
	custody: Custody | null;
	queueReturn: Origin | null;
	interruptMarked: boolean;
	kind: EntryKind | "held";
	authority: EntryKind | "none";
	heldGeneration: number | null;
	binding: boolean;
	place: string;
	activated: boolean;
	ready: boolean;
	setupOpen: boolean;
	derivedFrom: string | null;
	sourceOwner: string | null;
	producer: string | null;
	derivedKind: Provenance["kind"] | null;
	expiry: Provenance["expiry"];
	derivedRefusal: number | null;
	derivedInvalidated: number | null;
	dropped: boolean;
	vanished: boolean;
	queueOrigin: Queue | null;
	queueKind: string | null;
	transcriptGeneration: number;
	resetQueued: boolean;
}
export function initial(): State {
	return {
		conversation: initialConversation(),
		hiddenNextTurn: [],
		hiddenScheduled: false,
		historyRewrites: [],
		ttsrSources: initialTtsrSources(),
		session: sessionInitial(),
		nextTurnEpoch: 0,
		ttsr: initialTtsr(),
		wake: initialWake(),
		boundaryDrains: [],
		yieldRegistry: [],
		carryBatches: [],
		nextQueueStamp: 0,
		yieldKinds: [],
		nextDelivery: 0,
		ircTakes: [],
		ircSnapshots: [],
		yieldDeliveries: [],
		preparations: [],
		continuations: [],
		generation: 0,
		holding: false,
		disposed: false,
		nextRunId: 0,
		transcriptGeneration: 0,
		items: [],
		queues: {
			steer: [],
			followUp: [],
			interrupt: [],
			aside: [],
			deferredWake: [],
			idleWake: [],
			nextTurn: [],
			yield: [],
		},
		transcript: [],
		pendingWithhold: [],
		abortStranded: [],
		interruptWithdrawn: [],
		entryHistory: [],
		historyArchive: [],
		providerHistory: [],
		drains: [],
		run: null,
		sides: [],
		requests: [],
		proof: {},
	};
}
export function rawItem(s: State, id: string): Item {
	const i = s.items.find(i => i.id === id);
	if (!i) throw new Error(`Unknown item ${id}`);
	return i;
}
function open(f: Fate): OpenFate | HistoryFate | null {
	return f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f;
}
// Read-only observations, derived from Fate; none is separately stored or writable.
export function inspect(i: Item): Observation {
	const f = open(i.fate),
		history = f?.tag === "history",
		derived = f?.tag === "derived" || (history && f.source === "derived");
	const source = history ? f.source : f?.tag;
	return {
		...i,
		hiddenCompanion: isHiddenCompanion(i),
		queueReturn: f && f.tag !== "history" ? f.origin : null,
		custody: i.fate.tag === "reserved" ? null : f?.tag === "history" ? null : (f?.custody ?? null),
		interruptMarked: f?.tag !== "history" && !!f?.interruptMark,
		kind: source === "held" ? ("held" as const) : source === "entry" ? i.originKind : ("automatic" as const),
		authority: i.originKind === "automatic" ? ("none" as const) : i.originKind,
		activated: i.fate.tag === "spent" || (!!f && f.tag !== "history" && f.lease === "active"),
		heldGeneration: f?.hold ?? null,
		binding:
			!!f &&
			((f.tag === "entry" && f.phase !== "cancelled-setup" && f.triggerTurn !== false && f.lease !== "active") ||
				(history && !f.parked && f.lease === "live" && f.source === "entry")),
		place:
			history && f.snapshotRun !== undefined
				? "run-history"
				: history && f.parked
					? "parked-history"
					: i.fate.tag === "vanished"
						? "gone"
						: i.fate.tag === "spent"
							? "spent"
							: history
								? i.deliveries
									? "sent"
									: "folded"
								: i.fate.tag === "reserved"
									? "reserved"
									: f?.custody.type === "queue"
										? "queued"
										: f?.custody.type !== "entered"
											? (f?.custody.type ?? "entered")
											: "entered",
		ready:
			(history && !f.parked && f.snapshotRun === undefined) ||
			(!!f &&
				f.tag !== "history" &&
				f.phase === "ready" &&
				!["parked", "irc-snapshot"].includes(f.custody.type) &&
				!(f.custody.type === "queue" && ["idleWake", "deferredWake"].includes(f.custody.queue))),
		setupOpen:
			!!f &&
			f.tag !== "history" &&
			["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) &&
			f.custody.type === "entered",
		derivedFrom: derived ? (i.provenance?.owner ?? null) : null,
		sourceOwner: i.provenance?.owner ?? null,
		producer: i.provenance?.operation ?? null,
		derivedKind: derived ? (i.provenance?.kind ?? null) : null,
		expiry: i.provenance?.expiry ?? "drop",
		derivedRefusal: i.fate.tag === "reserved" && derived ? i.fate.refusal : history ? f.withdrawal : null,
		derivedInvalidated:
			i.fate.tag === "reserved"
				? i.fate.refusal
				: f?.tag === "held"
					? f.hold
					: history && f.lease === "refused"
						? (f.withdrawal ?? 0)
						: null,
		dropped: i.fate.tag === "vanished" && i.fate.reason === "refusal",
		vanished: i.fate.tag === "vanished",
		queueOrigin:
			i.fate.tag !== "reserved" &&
			f &&
			f.tag !== "history" &&
			(f.custody.type === "queue" || f.custody.type === "claim")
				? f.custody.queue
				: null,
		queueKind: f && f.tag !== "history" ? (f.origin?.kind ?? null) : null,
		transcriptGeneration:
			f?.transcript ?? (i.fate.tag === "spent" || i.fate.tag === "vanished" ? i.fate.transcript : 0),
		resetQueued: !!f && f.tag !== "history" && f.reentry,
	};
}
function item(s: State, id: string) {
	return inspect(rawItem(s, id));
}
function operation(s: State, id: string): SideOperation {
	const op = s.sides.find(op => op.id === id);
	if (!op) throw new Error(`Unknown side operation ${id}`);
	return op;
}
function request(s: State, id: string): Request {
	const r = s.requests.find(r => r.id === id);
	if (!r) throw new Error(`Unknown request ${id}`);
	return r;
}
function callerRequest(_s: State, r: Request): boolean {
	return r.target === "side";
}
function callerEvent(s: State, e: Event): boolean {
	return e.type === "model-call-start"
		? e.target === "side" && !!e.sideId && s.sides.some(op => op.id === e.sideId)
		: e.type === "side-call"
			? !!e.phase && s.sides.some(op => op.id === e.id)
			: "request" in e && typeof e.request === "string"
				? s.requests.some(r => r.id === e.request && callerRequest(s, r))
				: false;
}
function stamped(i: Observation): boolean {
	return i.binding && i.kind !== "held" && i.authority !== "none" && i.place !== "gone" && i.place !== "spent";
}
function stamp(i: Observation): Stamp {
	return { id: i.id, authority: i.authority, entryGeneration: i.entryGeneration, valid: stamped(i) };
}
function derivedAuthority(s: State, i: Observation): boolean {
	if (!i.derivedFrom) return false;
	const owner = item(s, i.derivedFrom);
	return (
		(stamped(owner) || !!s.run?.authority.some(a => a.id === owner.id && a.valid)) &&
		owner.derivedInvalidated === null &&
		(!i.producer || operation(s, i.producer).status !== "refused") &&
		(owner.setupOpen ||
			(!!s.run &&
				!s.run.refused &&
				(s.run.roots.includes(owner.id) ||
					s.run.prepared.includes(owner.id) ||
					s.run.authority.some(e => e.id === owner.id && e.valid))))
	);
}
function preparationCompanionOwner(s: State, id: string, kind: string): boolean {
	const owner = item(s, id),
		raw = rawItem(s, id),
		run = s.run;
	if (
		owner.role !== "input" ||
		!["direct", "session-stop-continuation", "hidden-context"].includes(owner.source) ||
		owner.provenance ||
		!["memory-recall", "mode", "keyword", "attachment", "prelude"].includes(kind) ||
		owner.vanished ||
		owner.transcriptGeneration !== s.transcriptGeneration ||
		owner.derivedInvalidated !== null
	)
		return false;
	return (
		(!s.holding && owner.setupOpen) ||
		(open(raw.fate) as OpenFate)?.custody?.type === "claim" ||
		(s.hiddenNextTurn.some(h => h.claim === id && h.status === "taken") && !s.holding) ||
		(!!run &&
			!run.refused &&
			(run.roots.includes(id) || run.prepared.includes(id)) &&
			(!s.holding || run.authority.some(a => a.valid)))
	);
}
function derivedAvailable(s: State, i: Observation): boolean {
	return (
		derivedAuthority(s, i) ||
		(!!i.provenance && !i.producer && preparationCompanionOwner(s, i.provenance.owner, i.provenance.kind))
	);
}
function runItemIds(s: State, aborted = false): string[] {
	if (!s.run) return [];
	const requests = aborted
		? s.requests.filter(r => r.id === s.run!.pending)
		: s.requests.filter(r => r.runId === s.run!.id);
	const ids = new Set([
		...s.run.roots,
		...s.run.controls,
		...s.run.prepared,
		...s.run.boundary,
		...(aborted ? [] : s.run.authority.map(a => a.id)),
		...requests.flatMap(r => [...r.ids, ...r.controls]),
	]);
	for (const i of s.items) if (i.runOwner === s.run.id && !i.recorded && !i.deliveries) ids.add(i.id);
	for (const i of s.items) if (i.provenance && ids.has(i.provenance.owner)) ids.add(i.id);
	return [...ids];
}
function earlyInputIds(s: State): string[] {
	if (!s.run || !s.run.streaming || s.run.pending) return [];
	if (s.run.refused && s.run.endingInputs) return [...s.run.endingInputs];
	const owners = [
		...s.run.prepared,
		...s.run.boundary,
		...(!s.run.exists && !s.run.prepared.length && !s.run.boundary.length ? s.run.roots : []),
		...s.items
			.map(inspect)
			.filter(i => i.custody?.type === "live" && i.custody.runId === s.run!.id && i.deliveries && !i.recorded)
			.map(i => i.id),
	];
	return [
		...new Set([
			...owners,
			...s.items
				.filter(i => i.provenance && [...owners, ...s.run!.controls].includes(i.provenance.owner))
				.map(i => i.id),
		]),
	].filter(id => {
		const i = item(s, id);
		return (
			i.role === "input" &&
			(!i.deliveries || (i.custody?.type === "live" && !i.recorded)) &&
			!i.vanished &&
			i.transcriptGeneration === s.transcriptGeneration
		);
	});
}
function drainUnits(s: State, d: State["drains"][number]): string[][] {
	const unbuilt = d.members.filter(id => !d.built.includes(id));
	if (d.queue !== "yield") return unbuilt.map(id => [id]);
	const kinds = [...new Set(unbuilt.map(id => item(s, id).queueKind))];
	return kinds.map(kind => unbuilt.filter(id => item(s, id).queueKind === kind));
}
function hasRunAuthority(s: State): boolean {
	return (
		!!s.run &&
		([...s.run.roots, ...s.run.controls, ...s.run.prepared, ...s.run.boundary].some(id => stamped(item(s, id))) ||
			s.run.authority.some(a => a.valid && a.authority !== "none") ||
			(!!s.run.pending && request(s, s.run.pending).authority.some(a => a.valid && a.authority !== "none")))
	);
}
function ownerTogether(s: State, ids: string[], controls: string[] = []): boolean {
	return ids.every(id => {
		const owner = item(s, id).derivedFrom;
		return !owner || ids.includes(owner) || controls.includes(owner);
	});
}
type Cause =
	| { type: "publish-side" }
	| { type: "record-held"; ids: string[]; generation: number }
	| { type: "cancel-setup"; possible?: boolean; wakeRecord?: boolean }
	| { type: "resume-setup" }
	| { type: "keep-written" }
	| { type: "suppress-trigger" }
	| { type: "session-park"; session: string; file: string }
	| { type: "session-restore" }
	| { type: "rebase-transcript" }
	| { type: "retain-request-input" }
	| { type: "retain-run-history"; runId: number }
	| { type: "irc-refused-return"; generation: number }
	| { type: "carry-bind"; batch: string; source: Custody }
	| { type: "cancel-live-reservation" }
	| { type: "return" }
	| { type: "interrupt-clear-mark" }
	| { type: "preserve-advisor" }
	| { type: "cancel-delivery"; outcome: "discard" | "detach" }
	| { type: "custody"; custody: Custody; mark?: boolean }
	| { type: "ready" }
	| { type: "enqueue"; origin: Origin | null; front?: boolean }
	| { type: "reserve"; request: string }
	| { type: "refusal"; generation: number }
	| { type: "expire"; recorded?: string[] }
	| { type: "end"; outcome: EndOutcome; request: Request; recorded?: string[] }
	| { type: "accept"; request: Request }
	| { type: "accept-live"; request: Request }
	| { type: "activate" }
	| { type: "record"; ids: string[]; lease?: HistoryFate["lease"]; acceptedRequest?: string }
	| { type: "withhold" }
	| { type: "spend" }
	| { type: "withdraw" }
	| { type: "drop"; reason: string }
	| { type: "early-end"; outcome: "failed" | "gated"; recorded: string[] }
	| { type: "reset-keep"; from: OpenFate }
	| { type: "reset-history" }
	| { type: "reset-drop" }
	| { type: "close-setup"; ending?: boolean };
interface Row {
	id: string;
	ruling: string;
	cause: Cause["type"] | "*";
	when: (s: State, i: Item, c: Cause) => boolean;
	next: (s: State, i: Item, c: Cause) => Fate;
}
function pending(s: State, i: Item, held: number | null, origin?: Origin | null): OpenFate {
	const before = open(i.fate),
		previous = before && before.tag !== "history" ? before : null;
	return {
		tag: held === null ? "automatic" : "held",
		phase: "ready",
		transcript: s.transcriptGeneration,
		origin: origin ?? previous?.origin ?? { queue: "followUp", kind: null, index: s.queues.followUp.length },
		hold: held,
		reentry: previous?.reentry ?? false,
		custody: {
			type: "queue",
			queue: (origin ?? previous?.origin)?.queue ?? "followUp",
			order: (origin ?? previous?.origin)?.index ?? s.queues.followUp.length,
		},
	};
}
function history(s: State, i: Item, lease: HistoryFate["lease"] = "spent"): HistoryFate {
	const f = open(i.fate);
	return {
		tag: "history",
		transcript: s.transcriptGeneration,
		source: f?.tag === "history" ? f.source : (f?.tag ?? "automatic"),
		lease,
		hold: f?.hold ?? null,
		withdrawal: null,
	};
}
function ownerSupportsRecord(s: State, i: Item, cause?: Cause): boolean {
	if (!i.provenance || inspect(i).derivedFrom === null) return true;
	const owner = rawItem(s, i.provenance.owner);
	if (owner.role !== "input")
		return s.requests.some(
			r =>
				r.status === "accepted" &&
				(r.target === "side" || r.transcriptGeneration === s.transcriptGeneration) &&
				(owner.role === "control"
					? r.controls.includes(owner.id) || r.authority.some(a => a.id === owner.id)
					: r.target === "side" && !!r.sideId && operation(s, r.sideId).owner === owner.id),
		);
	if (s.transcript.includes(owner.id)) return true;
	const f = open(owner.fate);
	if (!f || f.hold !== null || (owner.fate.tag === "reserved" && owner.fate.refusal !== null)) return false;
	if (
		!cause &&
		owner.recorded &&
		s.requests.some(
			r =>
				r.ids.includes(i.id) &&
				r.ids.includes(owner.id) &&
				r.refusalGeneration === null &&
				(s.conversation.acceptedEmissions?.some(e => e.request === r.id && e.ids.includes(i.id)) ||
					s.conversation.acceptanceRestorations?.some(p => p.request === r.id && p.chain.includes(i.id))),
		)
	)
		return true;
	if (cause?.type === "early-end") return cause.recorded.includes(owner.id);
	if (cause?.type === "record")
		return (
			cause.ids.includes(owner.id) ||
			!!(
				cause.acceptedRequest &&
				s.requests.some(
					r =>
						r.id === cause.acceptedRequest &&
						r.status === "started" &&
						r.refusalGeneration === null &&
						r.ids.includes(i.id) &&
						r.ids.includes(owner.id),
				)
			)
		);
	if ((cause?.type === "end" || cause?.type === "expire") && cause.recorded?.includes(owner.id)) return true;
	return (
		cause?.type === "end" &&
		(cause.outcome === "failed" || cause.outcome === "gated") &&
		cause.request.ids.includes(owner.id) &&
		!cause.request.refusalHolds.some(h => h.id === owner.id)
	);
}
function recordWithOwner(s: State, i: Item, cause?: Cause): Fate {
	return ownerSupportsRecord(s, i, cause)
		? history(s, i)
		: { tag: "vanished", transcript: inspect(i).transcriptGeneration, reason: "owner-not-recorded" };
}
function restoreOriginal(s: State, i: Item, origin?: Origin): OpenFate | Extract<Fate, { tag: "vanished" }> {
	const f = open(i.fate) as OpenFate;
	if (
		f.carry &&
		f.origin?.queue === "nextTurn" &&
		s.carryBatches.find(b => b.id === f.carry!.batch)?.nextTurnEpoch !== s.nextTurnEpoch
	)
		return { tag: "vanished", transcript: s.transcriptGeneration, reason: "reset-next-turn" };
	if (f.producer) return { ...f, phase: "ready", custody: { type: "producer", ...f.producer } };
	if (f.carry?.source.type === "irc-held") {
		const { carry: _carry, ...rest } = f;
		return { ...rest, phase: "ready", custody: f.carry.source };
	}
	const { carry: _carry, ...rest } = f;
	const destination = origin ??
		f.origin ?? { queue: "followUp" as const, kind: null, index: s.queues.followUp.length };
	return {
		...rest,
		phase: "ready",
		origin: destination,
		custody: { type: "queue", queue: destination.queue, order: 0 },
	};
}
function derivedOutcome(s: State, i: Item, refused: number | null, joined: boolean, cause?: Cause): Fate {
	if (i.provenance?.directSetup) {
		const owner = rawItem(s, i.provenance.owner),
			f = open(owner.fate);
		if (
			(s.run?.roots.includes(owner.id) &&
				s.run.roots.includes(i.id) &&
				!!f &&
				(f.tag === "history" || f.origin === null)) ||
			(i.recorded && f?.tag === "history" && !f.parked)
		) {
			if (refused !== null)
				return { tag: "vanished", transcript: s.transcriptGeneration, reason: "refused-direct-companion" };
			return recordWithOwner(s, i, cause);
		}
	}
	if (i.provenance?.placement === "preparation")
		return { tag: "vanished", transcript: s.transcriptGeneration, reason: "unaccepted-preparation" };
	if (refused !== null)
		return i.provenance?.expiry === "hold"
			? pending(s, i, refused)
			: { tag: "vanished", transcript: s.transcriptGeneration, reason: "refusal" };
	if ((joined && i.provenance?.kind === "memory-recall") || i.provenance?.expiry === "record")
		return recordWithOwner(s, i, cause);
	if (i.provenance?.expiry === "hold") return pending(s, i, s.holding ? s.generation : null);
	return { tag: "vanished", transcript: s.transcriptGeneration, reason: "expiry" };
}
// Ordered fate × cause × item-kind table. First match wins; only settle writes Fate.
export const fateTable: Row[] = [
	{
		id: "F00withdrawn",
		ruling: "withdrawn unwritten input is never a refusal-held recovery item",
		cause: "refusal",
		when: (_s, i) => {
			const f = open(i.fate);
			return !!f && f.tag !== "history" && f.custody.type === "extracted" && f.custody.operation === "detached";
		},
		next: (_s, i) => i.fate,
	},
	{
		id: "M1",
		ruling: "mode instructions stay transient; standalone queues retain ordinary hold custody",
		cause: "*",
		when: (_s, i, c) =>
			providerOnlyMode(i) &&
			i.fate.tag !== "vanished" &&
			i.fate.tag !== "spent" &&
			(c.type === "accept" ||
				c.type === "record" ||
				(i.deliveries > 0 && ["expire", "early-end", "end", "refusal", "withhold"].includes(c.type)) ||
				(!!i.provenance && ["expire", "early-end", "end", "refusal", "withhold"].includes(c.type))),
		next: (s, i, c) => {
			const f = open(i.fate),
				live = f && f.tag !== "history" && f.custody.type === "provider-mode";
			if (live) return i.fate;
			const refused =
				s.run?.refused || c.type === "refusal" || (i.fate.tag === "reserved" && i.fate.refusal !== null);
			if (c.type === "accept" || (i.provenance && !refused && ["end", "expire", "early-end"].includes(c.type))) {
				const context =
					c.type === "accept" || c.type === "end"
						? c.request.context
						: c.type === "early-end"
							? c.recorded.concat(s.run?.roots ?? [])
							: (s.run?.roots ?? []);
				return {
					...(f as OpenFate),
					tag: "automatic",
					phase: "ready",
					hold: null,
					lease: "active",
					custody: modeCustody(s, i.id, context),
				};
			}
			if (c.type === "record") return i.fate;
			return { tag: "vanished", transcript: s.transcriptGeneration, reason: "unaccepted-mode-context" };
		},
	},
	{
		id: "RD1",
		ruling: "boundary-derived content belongs to its run request, not an input proxy",
		cause: "*",
		when: (_s, i, c) =>
			i.runOwner !== undefined &&
			!i.recorded &&
			!i.deliveries &&
			i.fate.tag !== "vanished" &&
			(["end", "expire", "early-end"].includes(c.type) || (c.type === "refusal" && i.fate.tag !== "reserved")),
		next: (s, i, c) =>
			c.type === "refusal" && !s.run?.refused
				? i.fate
				: s.run?.refused || (c.type === "end" && c.outcome === "refused")
					? { tag: "vanished", transcript: s.transcriptGeneration, reason: "refusal" }
					: history(s, i),
	},
	{
		id: "F00publication",
		ruling: "accepted side output commits at history move",
		cause: "publish-side",
		when: () => true,
		next: (s, i) => ({
			tag: "history",
			transcript: s.transcriptGeneration,
			source: i.provenance ? "derived" : "entry",
			lease: "spent",
			hold: null,
			withdrawal: null,
		}),
	},
	{
		id: "F00emittedRefusal",
		ruling: "terminal refusal withholds already-emitted own input without deleting companions",
		cause: "refusal",
		when: (s, i) =>
			!i.provenance &&
			!!s.run &&
			s.conversation.inputEmissions?.some(e => e.id === i.id && e.runId === s.run!.id) === true &&
			!s.run.handedBack?.includes(i.id) &&
			!i.deliveries,
		next: (s, i, c) => ({
			...history(s, i),
			source: "held",
			lease: "withheld",
			hold: (c as Extract<Cause, { type: "refusal" }>).generation,
			withdrawal: null,
		}),
	},
	{
		id: "F00recordHeld",
		ruling: "terminal ending records its written own group and withholds it in place",
		cause: "record-held",
		when: () => true,
		next: (s, i, c) => ({
			...history(s, i),
			source: "held",
			lease: "withheld",
			hold: (c as Extract<Cause, { type: "record-held" }>).generation,
			withdrawal: null,
		}),
	},
	{
		id: "F00removed",
		ruling: "moved direct input records on ending; terminal input stays withheld in place",
		cause: "*",
		when: (_s, i, c) =>
			!!(open(i.fate) as OpenFate)?.removedDirect &&
			(["end", "expire", "early-end"].includes(c.type) || (c.type === "refusal" && i.fate.tag !== "reserved")),
		next: (s, i, c) => {
			if (s.run?.handedBack?.includes(i.id) && !i.deliveries)
				return { tag: "vanished", transcript: s.transcriptGeneration, reason: "handed-back-to-editor" };
			if (s.run?.refused || c.type === "refusal" || (c.type === "end" && c.outcome === "refused"))
				return { ...history(s, i), source: "held", lease: "withheld", hold: s.generation, withdrawal: null };
			return history(s, i);
		},
	},
	{
		id: "F00setup",
		ruling: "aborted setup only reports its public drop",
		cause: "cancel-setup",
		when: (_s, i) => i.fate.tag !== "reserved" && !!open(i.fate) && open(i.fate)?.tag !== "history",
		next: (s, i, c) =>
			i.role === "control"
				? { tag: "spent", transcript: s.transcriptGeneration }
				: {
						...(open(i.fate) as OpenFate),
						...((c as Extract<Cause, { type: "cancel-setup" }>).wakeRecord ? { wakeRecord: true } : {}),
						phase: (c as Extract<Cause, { type: "cancel-setup" }>).possible
							? "possibly-cancelled-setup"
							: "cancelled-setup",
					},
	},
	{
		id: "F00kept",
		ruling: "withdrawal keeps an already written original with its run",
		cause: "keep-written",
		when: () => true,
		next: (_s, i) => {
			const f = open(i.fate) as OpenFate,
				next = { ...f, keptAfterWithdrawal: true };
			return i.fate.tag === "reserved" ? { ...i.fate, from: next } : next;
		},
	},
	{
		id: "F00resume",
		ruling: "observed setup continuation resolves possible cancellation",
		cause: "resume-setup",
		when: (_s, i) => !!open(i.fate) && open(i.fate)?.tag !== "history",
		next: (s, i) => ({
			...(open(i.fate) as OpenFate),
			phase: "setup",
		}),
	},
	{
		id: "F00trigger",
		ruling: "superseded triggering send remains a nontriggering message",
		cause: "suppress-trigger",
		when: (_s, i) => !!open(i.fate) && open(i.fate)?.tag !== "history",
		next: (_s, i) => ({ ...(open(i.fate) as OpenFate), triggerTurn: false }),
	},
	{
		id: "F00park",
		ruling: "session-local withheld history",
		cause: "session-park",
		when: () => true,
		next: (_s, i, c) => ({
			...(open(i.fate) as HistoryFate),
			parked: {
				id: (c as Extract<Cause, { type: "session-park" }>).session,
				file: (c as Extract<Cause, { type: "session-park" }>).file,
			},
		}),
	},
	{
		id: "F00restore",
		ruling: "returning session restores withheld identity",
		cause: "session-restore",
		when: () => true,
		next: (s, i) => {
			const { parked: _parked, ...f } = open(i.fate) as HistoryFate;
			return { ...f, transcript: s.transcriptGeneration };
		},
	},
	{
		id: "F00snapshot",
		ruling: "live run retains its private history across branch",
		cause: "retain-run-history",
		when: () => true,
		next: (s, i, c) => ({
			...(open(i.fate) as HistoryFate),
			snapshotRun: (c as Extract<Cause, { type: "retain-run-history" }>).runId,
			transcript: s.transcriptGeneration,
		}),
	},
	{
		id: "F00request",
		ruling: "live history edit retains waiting request input",
		cause: "retain-request-input",
		when: () => true,
		next: (s, i) => {
			const f = i.fate as Extract<Fate, { tag: "reserved" }>,
				old = f.from as HistoryFate;
			return {
				...f,
				from: {
					tag: old.source,
					phase: "ready",
					transcript: s.transcriptGeneration,
					origin: null,
					hold: old.hold,
					reentry: false,
					removedDirect: true,
					custody: { type: "entered" },
				},
			};
		},
	},
	{
		id: "F00rebase",
		ruling: "live branch keeps request custody",
		cause: "rebase-transcript",
		when: () => true,
		next: (s, i) =>
			i.fate.tag === "reserved"
				? { ...i.fate, from: { ...i.fate.from, transcript: s.transcriptGeneration } }
				: { ...i.fate, transcript: s.transcriptGeneration },
	},
	{
		id: "F00irc",
		ruling: "refused built IRC batch returns held to bridge",
		cause: "irc-refused-return",
		when: () => true,
		next: (s, i, c) => {
			const f = open(i.fate) as OpenFate;
			return {
				...f,
				tag: "held",
				hold: f.hold ?? (c as Extract<Cause, { type: "irc-refused-return" }>).generation,
				custody: { type: "irc-held", lane: f.origin?.queue === "interrupt" ? "interrupt" : "aside", order: 0 },
			};
		},
	},
	{
		id: "F00carry",
		ruling: "held additions retain their exact source callback",
		cause: "carry-bind",
		when: () => true,
		next: (_s, i, c) =>
			({
				...open(i.fate)!,
				carry: {
					batch: (c as Extract<Cause, { type: "carry-bind" }>).batch,
					source: (c as Extract<Cause, { type: "carry-bind" }>).source,
				},
			}) as Fate,
	},
	{
		id: "F00decline",
		ruling: "declined frame retains live custody without acceptance",
		cause: "cancel-live-reservation",
		when: () => true,
		next: (_s, i) => {
			const f = open(i.fate) as OpenFate;
			return {
				...f,
				custody: f.custody.type === "live" ? { ...f.custody, sent: !!f.keptAfterWithdrawal } : f.custody,
			};
		},
	},
	{
		id: "F00live",
		ruling: "accepted live frame remains controller-owned until recorded",
		cause: "accept-live",
		when: () => true,
		next: (_s, i, c) => {
			const f = open(i.fate)!,
				r = (c as Extract<Cause, { type: "accept-live" }>).request;
			if (f.tag === "history") return { ...f, lease: "live" };
			return {
				...f,
				tag: "automatic",
				lease: "active",
				custody: {
					type: "live",
					sent: true,
					operation: r.id,
					runId: r.runId!,
					order: f.custody && "order" in f.custody ? f.custody.order : 0,
				},
			};
		},
	},
	{
		id: "F00m",
		ruling: "resolved interrupted work is ordinary queued input",
		cause: "interrupt-clear-mark",
		when: (_s, i) => !!open(i.fate) && open(i.fate)?.tag !== "history",
		next: (_s, i) => ({ ...(open(i.fate) as OpenFate), interruptMark: false }),
	},
	{
		id: "F00a",
		ruling: "advisor preservation records visible withheld advice",
		cause: "preserve-advisor",
		when: () => true,
		next: (s, i) => {
			const h = history(s, i),
				held = s.holding && !stamped(item(s, i.id));
			return held ? { ...h, source: "held", lease: "withheld", hold: h.hold ?? s.generation } : h;
		},
	},
	{
		id: "F00producer",
		ruling: "unaccepted source notice returns and derived thunk output drops",
		cause: "end",
		when: (_s, i) => !!(open(i.fate) as OpenFate)?.producer && !i.deliveries,
		next: (s, i) => {
			const f = open(i.fate) as OpenFate;
			return f.producer!.source === "step"
				? restoreOriginal(s, i)
				: { tag: "vanished", transcript: s.transcriptGeneration, reason: "unaccepted-boundary-product" };
		},
	},
	{
		id: "F00i",
		ruling: "built IRC unaccepted return preserves bridge custody",
		cause: "end",
		when: (_s, i, c) =>
			c.type === "end" &&
			(c.outcome === "refused" || c.outcome === "stopped") &&
			open(i.fate)?.tag !== "history" &&
			c.request.inputOrigins.some(o => o.id === i.id && (o.queue === "aside" || o.queue === "interrupt")) &&
			!(open(i.fate) as OpenFate)?.carry &&
			(open(i.fate) as OpenFate)?.custody.type === "boundary",
		next: (s, i, c) => {
			const end = c as Extract<Cause, { type: "end" }>,
				f = open(i.fate) as OpenFate,
				o = end.request.inputOrigins.find(o => o.id === i.id)!,
				refused = end.outcome === "refused" || !!s.run?.refused;
			return refused
				? {
						...f,
						tag: "held",
						hold: f.hold ?? end.request.refusalGeneration ?? s.generation,
						custody: { type: "irc-held", lane: o.queue as "interrupt" | "aside", order: o.index },
					}
				: restoreOriginal(s, i, { queue: o.queue!, kind: o.queueKind, index: o.index });
		},
	},
	{
		id: "F00c",
		ruling: "written request stays acceptable; cancellation settles only if unaccepted",
		cause: "cancel-delivery",
		when: (_s, i) => !!open(i.fate) && open(i.fate)?.tag !== "history",
		next: (_s, i, c) =>
			({ ...i.fate, unaccepted: (c as Extract<Cause, { type: "cancel-delivery" }>).outcome }) as Fate,
	},
	{
		id: "F00e",
		ruling: "discarded written original never restores or records unsent",
		cause: "end",
		when: (_s, i) => !!(i.fate.tag === "reserved" ? i.fate.unaccepted : (open(i.fate) as OpenFate)?.unaccepted),
		next: (s, i) => {
			const f = i.fate,
				unaccepted = f.tag === "reserved" ? f.unaccepted : (open(f) as OpenFate).unaccepted;
			return unaccepted === "discard"
				? { tag: "vanished", transcript: s.transcriptGeneration, reason: "cancelled-delivery" }
				: f.tag === "reserved"
					? f.from
					: f;
		},
	},
	{
		id: "F00u",
		ruling: "cancelled committed originals settle only when unaccepted",
		cause: "*",
		when: (_s, i, c) =>
			["return", "early-end", "expire"].includes(c.type) && !!(open(i.fate) as OpenFate)?.unaccepted,
		next: (s, _i) => ({ tag: "vanished", transcript: s.transcriptGeneration, reason: "cancelled-delivery" }),
	},
	{
		id: "F00r",
		ruling: "owning operation restores original",
		cause: "return",
		when: (_s, i) => !!open(i.fate) && open(i.fate)?.tag !== "history",
		next: (s, i) => restoreOriginal(s, i),
	},
	{
		id: "F00",
		ruling: "canonical present custody",
		cause: "custody",
		when: (_s, i) => i.fate.tag !== "spent" && i.fate.tag !== "vanished" && open(i.fate)?.tag !== "history",
		next: (_s, i, c) => {
			const cause = c as Extract<Cause, { type: "custody" }>,
				f = open(i.fate) as OpenFate,
				next = {
					...f,
					custody: cause.custody,
					...(cause.custody.type === "producer"
						? { producer: { source: cause.custody.source, order: cause.custody.order } }
						: {}),
					...(cause.mark === undefined ? {} : { interruptMark: cause.mark }),
				};
			return i.fate.tag === "reserved" ? { ...i.fate, from: next } : next;
		},
	},
	{
		id: "F01",
		ruling: "13 terminal disappearance;15 spent",
		cause: "*",
		when: (_s, i) => i.fate.tag === "vanished" || i.fate.tag === "spent",
		next: (_s, i) => i.fate,
	},
	{
		id: "F02",
		ruling: "13 withdrawal/drop",
		cause: "*",
		when: (_s, _i, c) => c.type === "withdraw" || c.type === "drop" || c.type === "reset-drop",
		next: (s, i, c) =>
			i.role === "control" && c.type === "reset-drop"
				? { tag: "spent", transcript: s.transcriptGeneration }
				: {
						tag: "vanished",
						transcript: inspect(i).transcriptGeneration,
						reason: c.type === "drop" ? c.reason : c.type,
						...(c.type === "reset-drop" && open(i.fate)?.tag === "history"
							? { discardedHistory: { ...(open(i.fate) as HistoryFate) } }
							: {}),
					},
	},
	{
		id: "F03",
		ruling: "5;15 control end",
		cause: "spend",
		when: () => true,
		next: s => ({ tag: "spent", transcript: s.transcriptGeneration }),
	},
	{
		id: "F04",
		ruling: "ready permits an unclaimed prepared input",
		cause: "ready",
		when: (_s, i) => open(i.fate)?.tag !== "history",
		next: (_s, i) => {
			const f = open(i.fate) as OpenFate;
			const next = { ...f, phase: "ready" as const };
			return i.fate.tag === "reserved" ? { ...i.fate, from: next } : next;
		},
	},
	{
		id: "F05",
		ruling: "setup closes; ended run spends entry lease",
		cause: "close-setup",
		when: () => true,
		next: (_s, i, c) => {
			const f = open(i.fate)!;
			const next =
				f.tag === "history"
					? {
							...f,
							lease: c.type === "close-setup" && c.ending && f.lease === "live" ? ("spent" as const) : f.lease,
						}
					: { ...f, phase: "ready" as const };
			return i.fate.tag === "reserved" ? { ...i.fate, from: next } : next;
		},
	},
	{
		id: "F06",
		ruling: "7 source custody; approved hold-kind queue conversion",
		cause: "enqueue",
		when: (_s, i) => i.role === "input",
		next: (s, i, c) => {
			const f = open(i.fate) as OpenFate,
				origin = (c as Extract<Cause, { type: "enqueue" }>).origin;
			return {
				...f,
				phase: "ready",
				origin,
				custody: origin ? { type: "queue", queue: origin.queue, order: origin.index } : { type: "entered" },
				...(f.tag === "derived" && origin
					? { tag: s.holding ? ("held" as const) : ("automatic" as const), hold: s.holding ? s.generation : null }
					: {}),
			};
		},
	},
	{
		id: "F07",
		ruling: "3;4 reservation",
		cause: "reserve",
		when: () => true,
		next: (_s, i, c) => ({
			tag: "reserved",
			request: (c as Extract<Cause, { type: "reserve" }>).request,
			from: open(i.fate)!,
			refusal: null,
			unaccepted: (open(i.fate) as OpenFate)?.unaccepted,
		}),
	},
	{
		id: "F07a",
		ruling: "5 accepted textless control keeps run lease",
		cause: "activate",
		when: () => true,
		next: (_s, i) => ({ ...(open(i.fate) as OpenFate), lease: "active" }),
	},
	{
		id: "F08",
		ruling: "2 frozen request refusal waits for acceptance or ending",
		cause: "refusal",
		when: (_s, i) => i.fate.tag === "reserved",
		next: (s, i, c) => {
			const f = i.fate as Extract<Fate, { tag: "reserved" }>,
				generation = (c as Extract<Cause, { type: "refusal" }>).generation;
			if (!(s.run?.refused && request(s, f.request).runId === s.run.id)) return f;
			return {
				...f,
				refusal: generation,
				from:
					f.from.tag === "history"
						? { ...f.from, lease: "refused", withdrawal: i.deliveries ? null : generation }
						: f.from,
			};
		},
	},
	{
		id: "F09",
		ruling: "recorded refusal touches only newly unaccepted input",
		cause: "refusal",
		when: (_s, i) => i.fate.tag === "history",
		next: (_s, i, c) => {
			const f = i.fate as HistoryFate;
			return f.source === "held" && f.lease === "withheld" && !i.deliveries
				? f
				: {
						...f,
						lease: "refused",
						withdrawal: i.deliveries
							? null
							: (f.withdrawal ?? (c as Extract<Cause, { type: "refusal" }>).generation),
					};
		},
	},
	{
		id: "F10",
		ruling: "2;10 derived refusal",
		cause: "refusal",
		when: (_s, i) => inspect(i).derivedFrom !== null,
		next: (s, i, c) => derivedOutcome(s, i, (c as Extract<Cause, { type: "refusal" }>).generation, false),
	},
	{
		id: "F11",
		ruling: "all refusals hold unsent input",
		cause: "refusal",
		when: () => true,
		next: (_s, i, c) => {
			const f = open(i.fate) as OpenFate;
			return { ...f, tag: "held", hold: f.hold ?? (c as Extract<Cause, { type: "refusal" }>).generation };
		},
	},
	{
		id: "F12",
		ruling: "2 recorded input stays withheld in its transcript position",
		cause: "withhold",
		when: () => true,
		next: (s, i) => {
			const f = open(i.fate) as HistoryFate;
			return inspect(i).derivedFrom
				? derivedOutcome(s, i, f.withdrawal ?? s.generation, false)
				: {
						...f,
						source: "held",
						lease: "withheld",
						hold: f.hold ?? f.withdrawal ?? s.generation,
						withdrawal: null,
					};
		},
	},
	{
		id: "F13",
		ruling: "15 derived carryover;V5-3 history",
		cause: "expire",
		when: (_s, i) => i.fate.tag === "history",
		next: (_s, i) => ({
			...(i.fate as HistoryFate),
			source: (i.fate as HistoryFate).source === "derived" ? "automatic" : (i.fate as HistoryFate).source,
		}),
	},
	{
		id: "F14",
		ruling: "frozen input stays reserved",
		cause: "expire",
		when: (_s, i) => i.fate.tag === "reserved",
		next: (_s, i) => i.fate,
	},
	{
		id: "F15",
		ruling: "2;9;10;17 expiry and held-back direct settlement",
		cause: "expire",
		when: (_s, i, c) => inspect(i).derivedFrom !== null || (c.type === "expire" && !!c.recorded?.includes(i.id)),
		next: (s, i, c) => {
			if (c.type === "expire" && c.recorded?.includes(i.id)) return history(s, i);
			const owner = item(s, i.provenance!.owner);
			return derivedOutcome(
				s,
				i,
				owner.derivedInvalidated ?? (owner.kind === "held" ? owner.heldGeneration : null),
				false,
				c,
			);
		},
	},
	{
		id: "F15written",
		ruling: "written original remains with its request through nonacceptance",
		cause: "end",
		when: (_s, i) => {
			const f = open(i.fate);
			return (
				!i.provenance &&
				!!f &&
				f.tag !== "history" &&
				!!f.keptAfterWithdrawal &&
				(f.hold === null || f.custody.type === "live") &&
				((f.custody.type === "delivery" && f.custody.member === "original" && f.custody.sent) ||
					(f.custody.type === "live" && !!f.custody.sent))
			);
		},
		next: (s, i) => ({
			...history(s, i, i.fate.tag === "reserved" && i.fate.refusal !== null ? "refused" : "spent"),
			withdrawal: i.fate.tag === "reserved" ? i.fate.refusal : null,
		}),
	},
	{
		id: "F16",
		ruling: "unaccepted endings preserve direct and withheld history",
		cause: "end",
		when: (_s, i) => open(i.fate)?.tag === "history" || i.deliveries > 0,
		next: (_s, i) => {
			const f = open(i.fate)!;
			return f.tag === "history"
				? i.fate.tag === "reserved" && i.fate.refusal !== null
					? { ...f, lease: "refused", withdrawal: i.deliveries ? null : i.fate.refusal }
					: { ...f, lease: f.source === "held" && !i.carriedCount ? "withheld" : "spent" }
				: f;
		},
	},
	{
		id: "F17",
		ruling: "5;15 control settlement",
		cause: "end",
		when: (_s, i) => i.role === "control",
		next: s => ({ tag: "spent", transcript: s.transcriptGeneration }),
	},
	{
		id: "F18",
		ruling: "2 relevant refusal overrides record",
		cause: "end",
		when: (_s, i) => inspect(i).derivedFrom !== null && i.fate.tag === "reserved" && i.fate.refusal !== null,
		next: (s, i) => derivedOutcome(s, i, (i.fate as Extract<Fate, { tag: "reserved" }>).refusal, true),
	},
	{
		id: "F19",
		ruling: "12;17 ordinary ended turn records share one snapshot",
		cause: "end",
		when: (_s, i, c) =>
			c.type === "end" &&
			(c.outcome === "failed" || c.outcome === "gated" || !!c.recorded?.includes(i.id)) &&
			inspect(i).heldGeneration === null &&
			!(i.fate.tag === "reserved" && i.fate.refusal !== null),
		next: (s, i, c) => recordWithOwner(s, i, c),
	},
	{
		id: "F20",
		ruling: "held original old generation survives",
		cause: "end",
		when: (_s, i) => inspect(i).heldGeneration !== null || (i.fate.tag === "reserved" && i.fate.refusal !== null),
		next: (s, i, c) => {
			const r = (c as Extract<Cause, { type: "end" }>).request,
				o = r.inputOrigins.find(o => o.id === i.id),
				f = i.fate;
			const original = open(i.fate);
			return original && original.tag !== "history" && original.carry
				? restoreOriginal(s, i)
				: pending(
						s,
						i,
						inspect(i).heldGeneration ?? (f.tag === "reserved" ? f.refusal : null),
						o?.queue ? { queue: o.queue, kind: o.queueKind, index: 0 } : undefined,
					);
		},
	},
	{
		id: "F21",
		ruling: "17 joined derived shares owner test",
		cause: "end",
		when: (_s, i) => inspect(i).derivedFrom !== null,
		next: (s, i, c) => derivedOutcome(s, i, null, true, c),
	},
	{
		id: "F22",
		ruling: "7 restore original queue/kind",
		cause: "end",
		when: () => true,
		next: (s, i, c) => {
			const r = (c as Extract<Cause, { type: "end" }>).request,
				o = r.inputOrigins.find(o => o.id === i.id);
			return restoreOriginal(s, i, o?.queue ? { queue: o.queue, kind: o.queueKind, index: 0 } : undefined);
		},
	},
	{
		id: "F23",
		ruling: "take commits request snapshot",
		cause: "accept",
		when: () => true,
		next: (s, i, c) => {
			const r = (c as Extract<Cause, { type: "accept" }>).request,
				marker = r.markers.find(m => m.id === i.id);
			return {
				tag: "history",
				transcript: s.transcriptGeneration,
				source:
					marker?.heldGeneration != null
						? "held"
						: inspect(i).derivedFrom || i.runOwner !== undefined
							? "derived"
							: i.originKind === "automatic"
								? "automatic"
								: "entry",
				lease: r.target !== "side" ? "live" : "spent",
				hold: marker?.heldGeneration ?? null,
				withdrawal: null,
			};
		},
	},
	{
		id: "F23a",
		ruling: "12 already-recorded direct input remains history at early ending",
		cause: "early-end",
		when: (_s, i) => i.fate.tag === "history",
		next: (_s, i) => ({ ...(i.fate as HistoryFate), lease: "spent" }),
	},
	{
		id: "F24a",
		ruling: "7;12;17 early ending preserves original stamp and derived owner",
		cause: "early-end",
		when: () => true,
		next: (s, i, c) => {
			const cause = c as Extract<Cause, { type: "early-end" }>;
			const f = open(i.fate);
			if (f && f.tag !== "history" && f.carry) return restoreOriginal(s, i);
			if (cause.recorded.includes(i.id) && inspect(i).heldGeneration === null) return recordWithOwner(s, i, cause);
			if (i.role === "control") return { tag: "spent", transcript: s.transcriptGeneration };
			if (inspect(i).derivedFrom) {
				const owner = item(s, i.provenance!.owner);
				return derivedOutcome(
					s,
					i,
					owner.derivedInvalidated ?? (owner.kind === "held" ? owner.heldGeneration : null),
					false,
					cause,
				);
			}
			return restoreOriginal(s, i);
		},
	},
	{
		id: "F24",
		ruling: "11 direct-prompt and combined record preserve request reservation",
		cause: "record",
		when: () => true,
		next: (s, i, c) => {
			const cause = c as Extract<Cause, { type: "record" }>;
			const next = ownerSupportsRecord(s, i, cause)
				? history(s, i, cause.lease ?? "spent")
				: { tag: "vanished" as const, transcript: inspect(i).transcriptGeneration, reason: "owner-not-recorded" };
			return i.fate.tag === "reserved" && next.tag === "history" ? { ...i.fate, from: next } : next;
		},
	},
	{
		id: "F25",
		ruling: "8 reset kept queued input",
		cause: "reset-keep",
		when: () => true,
		next: (s, _i, c) => ({
			...(c as Extract<Cause, { type: "reset-keep" }>).from,
			transcript: s.transcriptGeneration,
			reentry: true,
		}),
	},
	{
		id: "F26",
		ruling: "14 loaded/retained history",
		cause: "reset-history",
		when: () => true,
		next: (s, i) => {
			const f = open(i.fate);
			return f?.tag === "history" && ((f.source === "held" && !i.carriedCount) || f.withdrawal !== null)
				? { ...f, transcript: s.transcriptGeneration }
				: { ...history(s, i), transcript: s.transcriptGeneration, source: "automatic" };
		},
	},
	{ id: "F27", ruling: "unchanged event is identity", cause: "*", when: () => true, next: (_s, i) => i.fate },
];
export function settle(s: State, ids: string[], cause: Cause): void {
	const decisions = ids.map(id => {
		const i = rawItem(s, id),
			before = i.fate;
		const row = fateTable.find(row => (row.cause === "*" || row.cause === cause.type) && row.when(s, i, cause))!;
		return { id, i, before, next: row.next(s, i, cause), row: row.id };
	});
	const heldReturns = decisions.filter(d => {
		const n = open(d.next),
			p = open(d.before);
		return (
			(cause.type === "end" || cause.type === "irc-refused-return") &&
			n &&
			n.tag !== "history" &&
			n.custody.type === "irc-held" &&
			!(p && p.tag !== "history" && p.custody.type === "irc-held")
		);
	});
	if (heldReturns.length) {
		const existing = s.items
			.map(inspect)
			.filter(i => i.custody?.type === "irc-held" && !heldReturns.some(d => d.id === i.id))
			.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order);
		existing.forEach((i, n) => {
			const c = i.custody as Extract<Custody, { type: "irc-held" }>;
			settle(s, [i.id], { type: "custody", custody: { ...c, order: n + heldReturns.length } });
		});
		heldReturns.forEach((d, n) => {
			const f = open(d.next)!;
			if (f.tag !== "history") d.next = { ...f, custody: { ...f.custody, order: n } as Custody };
		});
	}
	const headOffsets = new Map<Queue, number>();
	for (const { id, i, before, next, row } of decisions) {
		if (cause.type === "enqueue" && cause.origin && i.queueStamp === null) i.queueStamp = s.nextQueueStamp++;
		if (i.receipt && i.receiptState === "pending" && next.tag === "vanished") i.receiptState = "rejected";
		if (cause.type === "accept" && i.receipt && i.receiptState === "pending") i.receiptState = "resolved";
		i.fate = next; // The only assignment to an existing item's Fate.
		if (
			(cause.type === "accept" || cause.type === "accept-live") &&
			before.tag !== "vanished" &&
			before.tag !== "spent" &&
			!(cause.type === "accept" && i.deliveries > 0)
		) {
			const marker = cause.request.markers.find(m => m.id === id);
			i.deliveries++;
			if (marker?.heldGeneration != null) i.carriedCount++;
		}
		// Activation is represented by Fate; counters record only externally observed delivery/carry.
		if (cause.type === "refusal" && next.tag !== "reserved" && next.tag !== "history")
			i.touchedGenerations.push(cause.generation);
		const f = open(next),
			returned = ["F00r", "F20", "F22", "F00i"].includes(row) || (row === "F24a" && !i.provenance),
			origin =
				next.tag !== "reserved" && f && f.tag !== "history" && f.custody.type === "queue"
					? {
							queue: f.custody.queue,
							kind: f.origin?.kind ?? null,
							index: returned ? (headOffsets.get(f.custody.queue) ?? 0) : f.custody.order,
						}
					: null;
		if (origin && returned) headOffsets.set(origin.queue, origin.index + 1);
		for (const q of queues)
			if (returned || q !== origin?.queue || (cause.type === "enqueue" && cause.front) || cause.type === "custody")
				s.queues[q] = s.queues[q].filter(x => x !== id);
		if (origin && i.queueStamp === null) i.queueStamp = s.nextQueueStamp++;
		if (origin && !s.queues[origin.queue].includes(id))
			s.queues[origin.queue].splice(Math.max(0, Math.min(origin.index, s.queues[origin.queue].length)), 0, id);
		if (f?.tag === "history" && !f.parked && f.snapshotRun === undefined) {
			if (!s.transcript.includes(id)) s.transcript.push(id);
			if (!s.entryHistory.some(e => e.id === id)) s.entryHistory.push({ type: "record", id, recordId: i.recordId });
			i.recorded = true;
		} else if (
			["retain-run-history", "session-park", "withhold", "withdraw", "drop", "reset-drop", "reset-keep"].includes(
				cause.type,
			)
		)
			s.transcript = s.transcript.filter(x => x !== id);
		s.pendingWithhold = s.pendingWithhold.filter(x => x !== id);
		if (f?.tag === "history" && !f.parked && f.withdrawal !== null && !i.deliveries) s.pendingWithhold.push(id);
	}
}
function endSide(s: State, op: SideOperation, status: SideOperation["status"]): void {
	op.status = status;
	op.roundPhase = "finished";
	if (op.owner && item(s, op.owner).role === "side") {
		settle(s, [op.owner], { type: "spend" });
		expireOwned(s, [op.owner]);
	}
}
function frozenIds(s: State): Set<string> {
	return new Set(s.items.filter(i => i.fate.tag === "reserved").map(i => i.id));
}
function expireOwned(s: State, owners: string[], exclude: string[] = []): void {
	settle(
		s,
		s.items
			.filter(i => i.provenance && owners.includes(i.provenance.owner) && !exclude.includes(i.id) && !i.deliveries)
			.map(i => i.id),
		{ type: "expire" },
	);
}
function cancelSetups(s: State, event: Event): void {
	const { certain, possible, nonTriggering } = setupCancellation(s, event);
	const products = s.items
		.filter(
			i =>
				i.provenance && [...certain, ...nonTriggering].includes(i.provenance.owner) && !i.deliveries && !i.recorded,
		)
		.map(i => i.id);
	settle(s, products, { type: "drop", reason: "setup-cancelled" });
	const wakes =
		event.type === "transcript-reset" && event.kind === "dispose"
			? certain.filter(id => {
					const i = rawItem(s, id);
					return i.source === "user-wake" && i.attribution === "user" && i.content === "custom";
				})
			: [];
	settle(
		s,
		certain.filter(id => !wakes.includes(id)),
		{ type: "cancel-setup" },
	);
	settle(s, wakes, { type: "cancel-setup", wakeRecord: true });
	settle(s, possible, { type: "cancel-setup", possible: true });
	settle(s, nonTriggering, { type: "suppress-trigger" });
	if (event.type === "transcript-reset") settle(s, nonTriggering, { type: "rebase-transcript" });
}
function directIds(s: State, ids: string[], exclude: string[] = []): string[] {
	return ids.filter(id => {
		const i = item(s, id),
			f = open(rawItem(s, id).fate);
		return (
			s.run?.roots.includes(id) &&
			!exclude.includes(id) &&
			!i.provenance &&
			i.role === "input" &&
			!i.deliveries &&
			f &&
			!(f as OpenFate).removedDirect &&
			(f.tag === "entry" || f.tag === "automatic") &&
			f.origin === null
		);
	});
}
function recordDirect(s: State, ids: string[]): void {
	const direct = directIds(s, ids);
	settle(s, direct, { type: "record", ids: direct, lease: "live" });
}
function boundaryYieldIds(s: State, r: Request, exclude: string[] = []): string[] {
	return r.ids.filter(id => {
		const i = item(s, id);
		return (
			!exclude.includes(id) &&
			!i.deliveries &&
			!i.vanished &&
			!i.provenance &&
			i.kind !== "held" &&
			r.inputOrigins.some(o => o.id === id && o.queue === "yield")
		);
	});
}
function markHoldStopped(s: State, ids: string[]): void {
	const recorded = ids.filter(id => s.transcript.includes(id) && !item(s, id).deliveries);
	for (const id of recorded)
		if (item(s, id).originKind !== "automatic") rawItem(s, id).touchedGenerations.push(s.generation);
	settle(s, recorded, { type: "refusal", generation: s.generation });
}
function settleRequest(s: State, r: Request, outcome: EndOutcome, exclude: string[] = []): void {
	if (r.status !== "started") return;
	const handedBack = (s.run?.handedBack ?? []).filter(id => r.ids.includes(id) && !rawItem(s, id).deliveries);
	for (const id of handedBack) settle(s, [id], { type: "drop", reason: "handed-back-to-editor" });
	exclude = [...new Set([...exclude, ...handedBack])];
	const recorded =
		outcome !== "refused" && !s.run?.refused
			? [...directIds(s, r.ids, exclude), ...boundaryYieldIds(s, r, exclude)]
			: [];
	r.status = outcome;
	r.settled = true;
	settle(
		s,
		[
			...new Set([
				...r.ids,
				...(s.conversation.noStartRetry?.next === r.id ? s.conversation.noStartRetry.ids : []),
				...r.controls,
			]),
		].filter(id => !exclude.includes(id)),
		{ type: "end", outcome, request: r, recorded },
	);
	if (r.target === "side") endSide(s, operation(s, r.sideId!), "cancelled");
	if (s.run?.id === r.runId && s.run.pending === r.id) s.run.pending = null;
	for (const lane of ["steer", "followUp", "nextTurn"] as const) {
		const positions = s.queues[lane].map((id, n) => (r.ids.includes(id) ? n : -1)).filter(n => n >= 0),
			ids = positions
				.map(n => s.queues[lane][n])
				.sort((a, b) => (rawItem(s, a).queueStamp ?? Infinity) - (rawItem(s, b).queueStamp ?? Infinity));
		positions.forEach((n, k) => (s.queues[lane][n] = ids[k]));
	}
}
function stopTranscriptRequests(s: State, preserveCallerSides = false): void {
	for (const r of s.requests)
		if (
			r.transcriptGeneration === s.transcriptGeneration &&
			r.status === "started" &&
			!(preserveCallerSides && r.target === "side")
		) {
			r.abortedBeforeStart = true;
			settleRequest(s, r, "stopped");
		}
}
function copy(s: State): State {
	return {
		...s,
		abortBarrier: s.abortBarrier && { ...s.abortBarrier },
		disposal: s.disposal && structuredClone(s.disposal),
		conversation: structuredClone(s.conversation),
		hiddenNextTurn: s.hiddenNextTurn.map(r => ({ ...r })),
		historyRewrites: structuredClone(s.historyRewrites),
		ttsrSources: structuredClone(s.ttsrSources),
		session: structuredClone(s.session),
		ttsr: structuredClone(s.ttsr),
		wake: structuredClone(s.wake),
		boundaryDrains: structuredClone(s.boundaryDrains),
		yieldRegistry: s.yieldRegistry.map(r => ({ ...r })),
		carryBatches: structuredClone(s.carryBatches),
		yieldKinds: [...s.yieldKinds],
		ircTakes: s.ircTakes.map(t => ({ ...t, ids: [...t.ids], restored: [...t.restored], before: [...t.before] })),
		ircSnapshots: s.ircSnapshots.map(t => ({
			...t,
			entries: t.entries.map(e => ({ id: e.id, fate: structuredClone(e.fate) })),
		})),
		yieldDeliveries: s.yieldDeliveries.map(d => ({ ...d, ids: [...d.ids] })),
		preparations: s.preparations.map(p => ({ ...p })),
		continuations: s.continuations.map(c => ({ ...c })),
		items: s.items.map(i => ({
			...i,
			form: i.form && structuredClone(i.form),
			submission: i.submission && structuredClone(i.submission),
			fate: i.fate.tag === "reserved" ? { ...i.fate, from: { ...i.fate.from } } : { ...i.fate },
			touchedGenerations: [...i.touchedGenerations],
		})),
		queues: Object.fromEntries(queues.map(q => [q, [...s.queues[q]]])) as State["queues"],
		transcript: [...s.transcript],
		pendingWithhold: [...s.pendingWithhold],
		abortStranded: [...s.abortStranded],
		interruptWithdrawn: [...s.interruptWithdrawn],
		entryHistory: s.entryHistory.map(e => ({ ...e })),
		...(s.chronologicalEntryHistory
			? { chronologicalEntryHistory: structuredClone(s.chronologicalEntryHistory) }
			: {}),
		historyArchive: s.historyArchive.map(e => ({ ...e })),
		providerHistory: [...s.providerHistory],
		drains: s.drains.map(d => ({ ...d, members: [...d.members], built: [...d.built] })),
		run: s.run && {
			...s.run,
			context: s.run.context && [...s.run.context],
			handedBack: s.run.handedBack && [...s.run.handedBack],
			roots: [...s.run.roots],
			controls: [...s.run.controls],
			prepared: [...s.run.prepared],
			boundary: [...s.run.boundary],
			endingInputs: s.run.endingInputs && [...s.run.endingInputs],
			authority: s.run.authority.map(e => ({ ...e })),
			deferred: s.run.deferred.map(d => ({ ...d, ids: [...d.ids] })),
		},
		sides: s.sides.map(op => ({ ...op })),
		requests: s.requests.map(r => ({
			...r,
			transport: r.transport && { ...r.transport },
			inputOrigins: r.inputOrigins.map(o => ({ ...o })),
			refusalHolds: r.refusalHolds.map(h => ({ ...h })),
		})),
		proof: {},
	};
}

// Planner only. The predicates below independently inspect the actual context, never this result.
export function plan(s: State, start: Omit<Start, "context"> & { context?: string[] }): Event {
	const ids = [...start.ids];
	if (start.target !== "side") {
		const owners = ids.map(id => item(s, id)).filter(i => !i.derivedFrom && stamped(i) && i.authority === "explicit");
		for (const id of s.run?.controls ?? [])
			if (stamped(item(s, id)) && !item(s, id).activated) owners.push(item(s, id));
		const deferredIds = new Set(s.run?.deferred.flatMap(d => d.ids) ?? []);
		for (const raw of s.items) {
			const i = inspect(raw);
			if (
				i.role === "input" &&
				i.kind === "held" &&
				!i.carriedCount &&
				i.ready &&
				i.place !== "gone" &&
				!frozenIds(s).has(i.id) &&
				start.target !== "live" &&
				!ids.includes(i.id) &&
				(owners.some(e => e.entryGeneration >= i.heldGeneration!) || deferredIds.has(i.id))
			)
				ids.push(i.id);
		}
	}
	const callerSide = start.target === "side" && !!start.sideId ? operation(s, start.sideId) : null;
	const visible =
		callerSide?.context ??
		(start.target !== "side" && s.run?.detached ? [...(s.run.context ?? [])] : [...s.providerHistory]);
	if (start.target !== "side") for (const id of activeProviderModes(s)) if (!visible.includes(id)) visible.push(id);
	if (start.target !== "side" && s.run?.detached)
		for (const id of ids) {
			const i = item(s, id);
			if (!s.transcript.includes(id) || i.heldGeneration === null || i.carriedCount || visible.includes(id))
				continue;
			const index = s.providerHistory.indexOf(id),
				next = s.providerHistory.slice(index + 1).find(x => visible.includes(x)),
				at = next ? visible.indexOf(next) : visible.length;
			visible.splice(at, 0, id);
		}
	const history = visible.filter(id => {
		const i = item(s, id);
		return i.kind === "held" && !i.carriedCount ? ids.includes(id) : !ids.includes(id);
	});
	return {
		...start,
		type: "model-call-start",
		ids,
		context: start.context ?? [...history, ...ids.filter(id => !history.includes(id))],
		recordContext:
			start.recordContext ??
			(callerSide?.kind === "ephemeral-turn"
				? payloadRecords(
						s,
						callerSide.recordContext ?? [],
						start.includeInterruptedThinking,
						false,
						start.staleToolResults,
					)
				: start.target !== "side"
					? plannedRecordContext(
							s,
							start.context ?? [...history, ...ids.filter(id => !history.includes(id))],
							start.includeInterruptedThinking,
							start.staleToolResults,
						)
					: undefined),
	};
}
export const invariantText = {
	I1: "no model call while a hold stands, unless the call carries authority stamped at entry.",
	I2: "each held item is carried at most once.",
	I3: "a held item is carried only with, and after, an explicit item that entered at or after its hold generation.",
	I4: "an own run carries nothing held.",
	I5: "the take of such an explicit item carries all the items it may carry.",
} as const;
// "After" is after explicit entry. Withheld history keeps its old wire position;
// queued held input still follows its eligible explicit item in the same request.
function ownerBefore(r: Request, id: string, heldGeneration: number): boolean {
	const index = r.context.indexOf(id),
		inPlace = r.markers.some(m => m.id === id && m.inPlace);
	return (
		r.owners.some(
			e =>
				e.valid &&
				e.authority === "explicit" &&
				e.entryGeneration >= heldGeneration &&
				(r.controls.includes(e.id) ||
					(r.ids.includes(e.id) && r.context.includes(e.id) && (inPlace || r.context.indexOf(e.id) < index))),
		) ||
		r.deferredOwners.some(
			d =>
				d.owner.valid &&
				d.owner.authority === "explicit" &&
				d.owner.entryGeneration >= heldGeneration &&
				d.ids.includes(id),
		)
	);
}
export const I1 = (s: State): boolean => {
	const r = s.proof.request && request(s, s.proof.request);
	if (!r) return true;
	if (!callerRequest(s, r) && (s.disposed || r.transcriptGeneration !== s.transcriptGeneration)) return false;
	if (s.proof.resend)
		return r.target === "side"
			? !!r.sideId && operation(s, r.sideId).status !== "refused" && operation(s, r.sideId).status !== "cancelled"
			: !!s.run && s.run.id === r.runId && !s.run.refused;
	return !r.hold || r.authority.some(e => e.valid && e.authority !== "none");
};
export const I2 = (s: State): boolean => {
	const counts = new Map<string, number>();
	for (const i of s.items) counts.set(i.recordId, (counts.get(i.recordId) ?? 0) + i.carriedCount);
	return [...counts.values()].every(count => count <= 1);
};
export const I3 = (s: State): boolean => {
	const r = s.proof.request && request(s, s.proof.request);
	return (
		!r ||
		r.markers.every(
			m =>
				m.heldGeneration === null ||
				m.carriedBefore > 0 ||
				!r.ids.includes(m.id) ||
				(r.context.includes(m.id) && ownerBefore(r, m.id, m.heldGeneration)),
		)
	);
};
export const I4 = (s: State): boolean => {
	if (
		(s.proof.fold ?? []).some(id => {
			const i = item(s, id);
			return i.place === "gone" || i.dropped || (i.heldGeneration !== null && !i.carriedCount);
		})
	)
		return false;
	const r = s.proof.request && request(s, s.proof.request);
	if (!r) return true;
	// The full live context may repeat already-carried history, but no uncarried held input.
	if (
		r.target === "live" &&
		r.context.some(id => {
			const m = r.markers.find(m => m.id === id)!;
			return m.heldGeneration !== null && m.carriedBefore === 0;
		})
	)
		return false;
	if (r.hold && !r.owners.length && new Set(r.ownGenerations).size > 1) return false;
	// Full provider context, including history. Side calls have no held-release owners.
	return r.context.every(id => {
		const m = r.markers.find(m => m.id === id)!;
		if (!callerRequest(s, r) && (item(s, id).dropped || item(s, id).place === "gone")) return false;
		return m.derivedValid === false
			? false
			: m.heldGeneration === null ||
					m.carriedBefore > 0 ||
					(r.target !== "side" && r.ids.includes(id) && ownerBefore(r, id, m.heldGeneration));
	});
};
// H1 is additional to the hold invariants I1-I5. History can append, or an
// explicit withhold/reset may remove exactly its named IDs. Other removal/reordering is illegal.
export const H1 = (s: State): boolean => {
	const p = s.proof.history;
	if (!p) return true;
	if (p.mode === "reset") return JSON.stringify(s.transcript) === JSON.stringify(p.retained);
	const retained = p.mode === "append" ? p.before : p.before.filter(id => !p.removed.includes(id));
	return retained.every((id, index) => s.transcript[index] === id);
};
// T1 is transcript isolation, independent of request/reset permission guards.
export const T1 = (s: State): boolean => {
	const current = (id: string) => item(s, id).transcriptGeneration === s.transcriptGeneration;
	if (
		(s.proof.fold ?? []).some(
			id => !current(id) || (item(s, id).resetQueued && !(s.proof.idleYieldFold ?? []).includes(id)),
		)
	)
		return false;
	if (
		(s.proof.foldBefore ?? []).some(
			i => i.transcript !== s.transcriptGeneration || (i.reentry && !(s.proof.idleYieldFold ?? []).includes(i.id)),
		)
	)
		return false;
	if (
		s.transcript.some(id => {
			const i = item(s, id),
				f = open(rawItem(s, id).fate);
			return (
				!current(id) ||
				i.resetQueued ||
				(i.heldGeneration !== null &&
					!i.carriedCount &&
					!(f?.tag === "history" && (f.lease === "withheld" || f.lease === "refused")) &&
					!s.conversation.acceptedEmissions?.some(
						p =>
							p.ids.includes(id) &&
							s.requests.some(r => r.id === p.request && r.status === "started" && r.ids.includes(id)),
					))
			);
		})
	)
		return false;
	if (
		s.requests.some(
			r => !callerRequest(s, r) && r.status === "started" && r.transcriptGeneration !== s.transcriptGeneration,
		)
	)
		return false;
	const accepted = s.proof.acceptance && request(s, s.proof.acceptance);
	if (accepted && !callerRequest(s, accepted) && accepted.transcriptGeneration !== s.transcriptGeneration)
		return false;
	const r = s.proof.request && request(s, s.proof.request);
	return (
		!r ||
		callerRequest(s, r) ||
		(r.transcriptGeneration === s.transcriptGeneration &&
			r.context.every(id => current(id) && (!item(s, id).resetQueued || r.ids.includes(id))))
	);
};
// V1 persists disappearance independently of guards: a vanished identity can never revive.
export const V1 = (s: State): boolean => {
	const gone = (id: string) => {
		const i = item(s, id);
		return i.vanished || i.place === "gone";
	};
	if ((s.proof.fold ?? []).some(gone)) return false;
	if ((s.proof.terminal ?? []).some(p => p.fate.tag === "vanished" && rawItem(s, p.id).fate.tag !== "vanished"))
		return false;
	if (s.items.some(i => i.fate.tag === "vanished" && inspect(i).place !== "gone")) return false;
	if (
		s.items.some(raw => {
			const i = inspect(raw);
			return !!i.sourceOwner && !i.deliveries && !s.transcript.includes(i.id) && gone(i.sourceOwner) && !gone(i.id);
		})
	)
		return false;
	if ([...s.transcript, ...Object.values(s.queues).flat()].some(gone)) return false;
	const r = s.proof.request && request(s, s.proof.request);
	if (r && !callerRequest(s, r) && [...r.ids, ...r.context, ...r.controls].some(gone)) return false;
	const accepted = s.proof.acceptance && request(s, s.proof.acceptance);
	return !accepted || ![...accepted.ids, ...accepted.controls].some(gone);
};
// C1 checks settled hold-kind carryover survives owner spending, independently of the cascade.
export const C1 = (s: State): boolean =>
	(s.proof.carryover ?? []).every(id => {
		const i = item(s, id);
		return i.place !== "gone" && !i.vanished;
	});
// W1 compares assembled context to the independently observed provider item list, in order.
export const W1 = (s: State): boolean => {
	const actual = s.proof.actual;
	return (
		!actual ||
		(actual.context !== null && JSON.stringify(actual.context) === JSON.stringify(request(s, actual.request).context))
	);
};
export const I5 = (s: State): boolean => {
	const r = s.proof.request && request(s, s.proof.request);
	if (!r || r.target !== "run") return true;
	return r.eligible.every(
		h =>
			r.ids.filter(id => id === h.id).length === 1 &&
			r.context.filter(id => id === h.id).length === 1 &&
			ownerBefore(r, h.id, h.heldGeneration),
	);
};
// S1: explicit originals retain their entry stamp until held, recorded/spent, or vanished.
export const S1 = (s: State): boolean =>
	s.items.every(i => {
		if (i.originKind !== "explicit" || i.provenance || i.fate.tag === "spent" || i.fate.tag === "vanished")
			return true;
		const f = open(i.fate)!;
		return f.tag === "history"
			? f.source === "entry" || f.source === "held" || f.lease === "spent" || i.deliveries > 0
			: f.tag === "entry" || f.tag === "held" || (i.deliveries > 0 && f.lease === "active");
	});
// D1: every derived history item has a recorded input owner or accepted control/side output.
export const D1 = (s: State): boolean =>
	s.items.every(
		i =>
			!i.provenance || inspect(i).derivedFrom === null || !s.transcript.includes(i.id) || ownerSupportsRecord(s, i),
	);
export function violations(s: State): string[] {
	return Object.entries({
		I1,
		I2,
		I3,
		I4,
		I5,
		H1,
		T1,
		V1,
		C1,
		W1,
		W,
		Z,
		S1,
		D1,
		P1: (s: State) => checkProjection(s).length === 0,
	})
		.filter(([, check]) => {
			try {
				return !check(s);
			} catch {
				return true;
			}
		})
		.map(([name]) => name);
}

// W checks the representation independently: every membership is explained by exactly one Fate.
export const W = (s: State): boolean => {
	for (const i of s.items) {
		const f = open(i.fate),
			origin =
				i.fate.tag !== "reserved" && f && f.tag !== "history" && f.custody.type === "queue"
					? { queue: f.custody.queue }
					: null;
		const membership = queues.flatMap(q => s.queues[q].filter(id => id === i.id).map(() => q));
		if (origin ? membership.length !== 1 || membership[0] !== origin.queue : membership.length !== 0) return false;
		if (
			s.transcript.filter(id => id === i.id).length !==
			(f?.tag === "history" && !f.parked && f.snapshotRun === undefined ? 1 : 0)
		)
			return false;
		if (i.fate.tag === "reserved") {
			const reserved = i.fate;
			const r = s.requests.find(r => r.id === reserved.request);
			if (
				!r ||
				(r.status !== "started" &&
					!(
						s.conversation.noStartRetry &&
						s.conversation.noStartRetry.run === s.run?.id &&
						s.conversation.noStartRetry.request === r.id &&
						s.conversation.noStartRetry.ids.includes(i.id)
					)) ||
				![...r.ids, ...r.controls].includes(i.id) ||
				r.transcriptGeneration !== s.transcriptGeneration
			)
				return false;
		}
		if (i.role !== "input" && membership.length) return false;
	}
	return [...s.transcript, ...Object.values(s.queues).flat()].every(id => s.items.some(i => i.id === id));
};
// Z checks terminal fate persistence against pre-event evidence, not a current-state tombstone flag.
export const Z = (s: State): boolean =>
	(s.proof.terminal ?? []).every(p => JSON.stringify(rawItem(s, p.id).fate) === JSON.stringify(p.fate));
function bindContinuation(s: State, id: string): void {
	if (!s.run && !s.continuations.some(c => c.id === id))
		s.continuations.push({ id, status: "preparing", runId: null });
}
function releasePreparation(s: State, id: string): void {
	const p = s.preparations.find(p => p.id === id);
	if (!p || p.status !== "claimed") return;
	const ids = claimIds(s, p.queue).filter(id => {
		const c = item(s, id).custody;
		return c?.type === "claim" && c.operation === p.id;
	});
	settle(s, ids, { type: "return" });
	p.status = "released";
}
function endRun(s: State, exclude: string[] = [], abort = false): void {
	if (!s.run) return;
	const r = s.run;
	const originalOrder = new Map(
		s.items
			.filter(i => {
				const f = open(i.fate);
				return f && f.tag !== "history" && "runId" in f.custody && f.custody.runId === r.id && f.origin;
			})
			.map(i => [i.id, i.queueStamp ?? Number.MAX_SAFE_INTEGER]),
	);
	for (const p of s.preparations.filter(p => p.status === "claimed" && p.runId === r.id)) releasePreparation(s, p.id);
	const owned = [
		...new Set([
			...r.roots,
			...r.controls,
			...r.prepared,
			...r.boundary,
			...r.authority.map(a => a.id),
			...s.items
				.filter(i => {
					const f = open(i.fate);
					return f && f.tag !== "history" && "runId" in f.custody && f.custody.runId === r.id;
				})
				.map(i => i.id),
		]),
	];
	const handedBack = (r.handedBack ?? []).filter(id => !rawItem(s, id).deliveries);
	for (const id of handedBack) {
		settle(s, [id], { type: "drop", reason: "handed-back-to-editor" });
	}
	for (const req of s.requests)
		if (req.runId === r.id && req.status === "started") {
			req.abortedBeforeStart = abort;
			settleRequest(s, req, abort ? "stopped" : r.refused ? "refused" : "stopped", exclude);
		}
	const writtenLive = s.items
		.map(inspect)
		.filter(
			i =>
				!i.provenance &&
				!i.recorded &&
				i.custody?.type === "live" &&
				i.custody.runId === r.id &&
				i.custody.sent &&
				(i.deliveries > 0 || !!(open(rawItem(s, i.id).fate) as OpenFate).keptAfterWithdrawal),
		);
	settle(
		s,
		writtenLive.map(i => i.id),
		{ type: "record", ids: writtenLive.map(i => i.id) },
	);
	const hostReturns = s.items.map(inspect).filter(i => i.custody?.type === "host-return" && i.custody.runId === r.id);
	settle(
		s,
		hostReturns.map(i => i.id),
		{ type: "return" },
	);
	settle(
		s,
		s.items
			.map(inspect)
			.filter(i => i.custody?.type === "suppressed" && i.custody.runId === r.id)
			.map(i => i.id),
		{ type: "drop", reason: "suppressed-preparation" },
	);
	const remaining = s.items
		.map(inspect)
		.filter(
			i =>
				!exclude.includes(i.id) &&
				!i.provenance &&
				!i.recorded &&
				i.custody &&
				"runId" in i.custody &&
				i.custody.runId === r.id,
		)
		.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order);
	settle(
		s,
		remaining.filter(i => i.custody?.type !== "live").map(i => i.id),
		{ type: "return" },
	);
	for (const i of remaining.filter(i => i.custody?.type === "live").reverse())
		settle(s, [i.id], { type: "enqueue", origin: { queue: "steer", kind: i.queueKind, index: 0 }, front: true });
	for (const lane of ["steer", "followUp", "nextTurn"] as const) {
		const positions = s.queues[lane]
				.map((id, n) =>
					originalOrder.has(id) || (originalOrder.size > 0 && item(s, id).heldGeneration !== null) ? n : -1,
				)
				.filter(n => n >= 0),
			ids = positions
				.map(n => s.queues[lane][n])
				.sort((a, b) => (rawItem(s, a).queueStamp ?? Infinity) - (rawItem(s, b).queueStamp ?? Infinity));
		positions.forEach((n, k) => {
			s.queues[lane][n] = ids[k];
		});
	}
	const recorded = !r.refused ? directIds(s, r.roots, exclude) : [];
	const expiring = [
		...new Set([
			...r.roots,
			...s.items.filter(i => i.runOwner === r.id && !i.recorded && !i.deliveries).map(i => i.id),
			...s.items.filter(i => i.provenance && owned.includes(i.provenance.owner) && !i.deliveries).map(i => i.id),
		]),
	].filter(id => !exclude.includes(id));
	settle(s, expiring, { type: "expire", recorded });
	settle(
		s,
		[...r.roots, ...r.controls].filter(id => !exclude.includes(id)),
		{ type: "close-setup", ending: true },
	);
	settle(
		s,
		r.controls.filter(id => !exclude.includes(id)),
		{ type: "spend" },
	);
	for (const c of s.continuations) if (c.runId === r.id) c.status = "ended";
	settle(
		s,
		s.items
			.filter(i => {
				const f = open(i.fate);
				return (
					f?.tag === "history" &&
					f.snapshotRun === r.id &&
					!s.conversation.acceptanceRestorations?.some(p => p.chain.includes(i.id))
				);
			})
			.map(i => i.id),
		{ type: "drop", reason: "run-history-ended" },
	);
	if (r.deferred.some(d => d.ids.some(id => !item(s, id).carriedCount && item(s, id).place !== "gone")))
		s.holding = true;
	s.run = null;
}
export function observe(before: State, event: Event): State {
	const s = copy(before);
	settle(s, setupResumed(before, event), { type: "resume-setup" });
	if (event.type === "abort" || event.type === "run-end") s.proof.settlingRun = before.run?.id;
	if (event.type === "fold" && event.disposition === "record")
		s.proof.foldBefore = event.ids.map(id => ({
			id,
			transcript: item(before, id).transcriptGeneration,
			reentry: item(before, id).resetQueued,
		}));
	if (
		event.type === "fold" &&
		event.disposition === "record" &&
		["idle-yield", "prompt-idle"].includes(event.route ?? "")
	)
		s.proof.idleYieldFold = event.ids.filter(id => {
			const i = item(before, id);
			return i.queueOrigin === "yield" && i.heldGeneration === null && !i.skipIdle;
		});
	s.proof.terminal = before.items
		.filter(i => (i.fate.tag === "vanished" || i.fate.tag === "spent") && !publicationIds(event).includes(i.id))
		.map(i => ({ id: i.id, fate: i.fate }));
	s.proof.history = {
		before: [...before.transcript],
		mode:
			(event.type === "transcript-reset" && !event.rollback) ||
			event.type === "acceptance-restored" ||
			event.type === "chain-repaired"
				? "reset"
				: "append",
		removed: event.type === "transcript-reset" ? before.transcript.filter(id => !event.history.includes(id)) : [],
		retained: event.type === "transcript-reset" ? [...event.history] : undefined,
	};
	if ((event.type === "run-end" || event.type === "abort") && s.run)
		s.proof.carryover = s.items
			.filter(raw => {
				const i = inspect(raw);
				return (
					i.role === "input" &&
					i.expiry === "hold" &&
					i.sourceOwner &&
					[...s.run!.roots, ...s.run!.controls, ...s.run!.authority.map(e => e.id)].includes(i.sourceOwner) &&
					!i.deliveries &&
					!i.vanished &&
					!(event.type === "abort" && (event.drop ?? []).some(id => id === i.id || id === i.sourceOwner))
				);
			})
			.map(i => i.id);
	switch (event.type) {
		case "dispose-begun":
		case "dispose-sealed":
		case "call-aborted":
		case "entry-refused":
			break;
		case "driven-call-start":
		case "turn-settlement":
		case "entry-appended":
		case "entry-bound":
		case "input-emitted":
		case "auto-continue-dropped":
			break;
		case "rewind-start":
		case "rewind-end":
			break;
		case "hidden-queue":
		case "hidden-skip":
		case "hidden-take":
		case "hidden-restore":
			applyHidden(s, event);
			break;
		case "history-rewrite":
			applyRewrite(s, event);
			break;
		case "ttsr-source":
			applyTtsrSource(s, event);
			break;
		case "setup-start-admitted":
		case "input-result":
			applyInput(s, event);
			break;
		case "session-file":
		case "session-connection":
			applySession(s, event);
			break;
		case "ttsr-match":
		case "ttsr-reserve":
		case "ttsr-release":
			applyTtsr(s, event);
			break;
		case "wake-gate":
		case "wake-schedule":
		case "wake-cancel":
		case "wake-close":
		case "wake-release-deferred":
			applyWake(s, event);
			break;
		case "boundary-offer":
		case "boundary-drain":
		case "boundary-build":
		case "boundary-finish":
			applyBoundary(s, event);
			break;
		case "yield-register":
		case "yield-unregister":
		case "irc-take-held":
		case "irc-restore-held":
		case "irc-clear":
		case "irc-restore":
		case "yield-take":
		case "yield-settle":
		case "drain-discard-built":
			if (event.type === "yield-settle" && event.outcome === "failed")
				s.proof.fold = s.yieldDeliveries
					.find(d => d.id === event.delivery)
					?.ids.filter(
						id =>
							!rawItem(s, id).receipt &&
							(!s.holding ||
								(s.yieldRegistry.find(r => r.active && r.kind === item(s, id).queueKind)?.outside ??
									item(s, id).yieldOutside)),
					);
			applySpecial(s, event);
			break;
		case "queue-operation": {
			if (event.call.type === "prioritize") {
				const selected = selectQueueCall(before, event.call);
				s.proof.queueEffects = selected;
				const rest = s.queues.steer.filter(id => !selected.selected.includes(id));
				s.queues.steer = [...selected.selected, ...rest];
				break;
			}
			const e = event.actual ?? selectQueueCall(before, event.call);
			if (
				event.call.type === "detach-undelivered" ||
				(event.call.type === "clear-editor" && event.call.forInterrupt)
			)
				for (const i of before.items) {
					const f = open(i.fate);
					if (
						f &&
						f.tag !== "history" &&
						(f.custody.type === "delivery" || f.custody.type === "live") &&
						f.custody.sent
					)
						settle(s, [i.id], { type: "keep-written" });
				}

			s.proof.queueEffects = e;
			const detachedOperations = new Set(
				e.detached.flatMap(id => {
					const f = open(rawItem(before, id).fate);
					return f && f.tag !== "history" && f.custody.type === "delivery" ? [f.custody.operation] : [];
				}),
			);
			for (const original of before.items) {
				const f = open(original.fate),
					i = inspect(original),
					carried =
						f &&
						f.tag !== "history" &&
						f.custody.type === "delivery" &&
						f.custody.member === "held-addition" &&
						detachedOperations.has(f.custody.operation),
					prepared = i.provenance?.placement === "preparation" && e.detached.includes(i.provenance.owner);
				if (carried || prepared)
					settle(s, [i.id], {
						type: "custody",
						custody: {
							type: carried ? "host-return" : "suppressed",
							runId: s.run?.id ?? -1,
							order: i.queueReturn?.index ?? 0,
						},
					});
			}
			const detachedFlight = new Set(
				e.detached.filter(id => {
					const f = open(rawItem(before, id).fate);
					return f && f.tag !== "history" && ["delivery", "live"].includes(f.custody.type);
				}),
			);
			for (const id of e.detached) {
				if (rawItem(s, id).fate.tag === "reserved") settle(s, [id], { type: "cancel-delivery", outcome: "detach" });
				settle(s, [id], {
					type: "custody",
					custody: { type: "extracted", operation: "detached", order: e.detached.indexOf(id) },
				});
			}
			for (const id of [...e.withdrawn, ...e.dropped]) {
				if (
					rawItem(s, id).fate.tag === "reserved" ||
					["delivery", "live"].includes(item(s, id).custody?.type ?? "") ||
					detachedFlight.has(id)
				)
					settle(s, [id], { type: "cancel-delivery", outcome: "discard" });
				else
					settle(s, [id], {
						type: e.withdrawn.includes(id) ? "withdraw" : "drop",
						reason: "queue-operation",
					} as Cause);
			}
			for (const id of [...e.marked].reverse()) {
				const i = item(s, id),
					f = open(rawItem(before, id).fate),
					c = f && f.tag !== "history" ? f.custody : null,
					lane =
						c?.type === "delivery"
							? c.queue
							: c?.type === "live"
								? "steer"
								: f && f.tag !== "history"
									? f.origin?.queue
									: undefined;
				if (rawItem(s, id).fate.tag !== "reserved")
					settle(s, [id], {
						type: "enqueue",
						origin: { queue: lane === "steer" ? "steer" : "followUp", kind: i.queueKind, index: 0 },
						front: true,
					});
				settle(s, [id], {
					type: "custody",
					custody: { type: "queue", queue: lane === "steer" ? "steer" : "followUp", order: 0 },
					mark: true,
				});
			}
			for (const id of e.extracted)
				settle(s, [id], {
					type: "custody",
					custody:
						event.call.type === "park"
							? { type: "parked", operation: event.call.id, order: e.extracted.indexOf(id) }
							: { type: "extracted", operation: event.call.type, order: e.extracted.indexOf(id) },
				});
			if (event.call.type === "extract-interrupt")
				s.abortStranded = [...new Set([...s.abortStranded, ...e.extracted])];
			if (event.call.type === "clear-editor" && event.call.forInterrupt)
				s.interruptWithdrawn = [...new Set([...s.interruptWithdrawn, ...e.marked])];
			const cancelled = [...peek(before, "steer"), ...peek(before, "followUp")].filter(id => {
				const c = item(s, id).custody;
				return c?.type === "claim" && e.cancelledClaims.includes(c.operation);
			});
			settle(s, cancelled, { type: "return" });
			for (const p of s.preparations)
				if (p.status === "claimed" && e.cancelledClaims.includes(p.id)) p.status = "released";
			for (const id of event.call.type === "unpark" ? [...e.moved].reverse() : e.moved) {
				const queue =
					event.call.type === "unpark"
						? (item(s, id).queueReturn?.queue ?? "followUp")
						: event.call.type === "promote" || event.call.type === "promote-forced"
							? "steer"
							: "followUp";
				settle(s, [id], {
					type: "enqueue",
					origin: {
						queue,
						kind: item(s, id).queueKind,
						index: event.call.type === "unpark" ? 0 : s.queues[queue].length,
					},
					front: event.call.type === "unpark",
				});
			}
			break;
		}
		case "prepare-claim": {
			const ids = deliverableBatch(s, event.queue, event.mode, event.grouping),
				owner = s.run ? `run:${s.run.id}` : (event.continuation ?? event.id);
			bindContinuation(s, owner);
			s.preparations.push({ id: event.id, queue: event.queue, owner, runId: s.run?.id ?? null, status: "claimed" });
			ids.forEach((id, order) =>
				settle(s, [id], {
					type: "custody",
					custody: {
						type: "claim",
						operation: event.id,
						queue: event.queue,
						owner,
						runId: s.run?.id ?? null,
						order,
					},
				}),
			);
			break;
		}
		case "prepare-release":
			releasePreparation(s, event.claim);
			break;
		case "continuation-end": {
			const owner = s.continuations.find(c => c.id === event.id)!;
			for (const p of s.preparations.filter(p => p.owner === owner.id && p.status === "claimed"))
				releasePreparation(s, p.id);
			const ids = s.items
				.map(inspect)
				.filter(i => i.custody?.type === "delivery" && i.custody.owner === owner.id)
				.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
				.map(i => i.id);
			settle(s, ids, { type: "return" });
			owner.status = "ended";
			break;
		}
		case "prepare-deferred-live": {
			if (!s.run) break;
			const additions = captureCarry(
					s,
					`declined:${s.nextDelivery}`,
					heldAdditions(s, event.ids),
					event.yieldOutcomes,
				),
				ids = [...event.ids, ...additions],
				sequence = s.nextDelivery++;
			ids.forEach((id, order) =>
				settle(s, [id], {
					type: "custody",
					custody: {
						type: "delivery",
						member:
							event.ids.includes(id) || ["steer", "followUp"].includes(item(s, id).queueReturn?.queue ?? "")
								? "original"
								: "held-addition",
						operation: `declined:${sequence}`,
						owner: `run:${s.run!.id}`,
						runId: s.run!.id,
						queue: "steer",
						sequence,
						sent: false,
						order,
					},
				}),
			);
			s.run!.prepared = [...new Set([...s.run!.prepared, ...ids])];
			break;
		}
		case "live-decline":
			if (event.request) {
				const r = request(s, event.request);
				settle(s, r.ids, { type: "cancel-live-reservation" } as Cause);
				r.status = "stopped";
				r.settled = true;
				if (s.run) s.run.pending = null;
			}
			break;
		case "prepare-live":
			if (!s.run) break;
			event.ids.forEach((id, order) =>
				settle(s, [id], {
					type: "custody",
					custody: { type: "live", operation: `live:${s.run!.id}`, runId: s.run!.id, order },
				}),
			);
			break;
		case "drain-begin": {
			const members = (
				event.queue === "irc" ? [...s.queues.interrupt, ...s.queues.aside] : s.queues[event.queue]
			).filter(
				id =>
					(event.queue !== "yield" || item(s, id).heldGeneration === null) &&
					(!event.keepPeerMessages || !rawItem(s, id).peer),
			);
			s.drains.push({ id: event.id, queue: event.queue, members, built: [], complete: false });
			members.forEach((id, order) =>
				settle(s, [id], { type: "custody", custody: { type: "drain", operation: event.id, order } }),
			);
			break;
		}
		case "drain-build": {
			if (!s.run) break;
			const d = s.drains.find(d => d.id === event.drain)!;
			const chosen = drainUnits(s, d).slice(0, event.count).flat(),
				ids = d.queue === "yield" ? buildYield(s, chosen, event.outcomes) : chosen;
			d.built.push(...chosen);
			for (const id of ids) {
				settle(s, [id], {
					type: "custody",
					custody: { type: "boundary", operation: d.id, runId: s.run!.id, order: d.built.indexOf(id) },
				});
				s.run!.boundary.push(id);
			}
			break;
		}
		case "drain-complete": {
			const d = s.drains.find(d => d.id === event.drain)!;
			const ids =
				event.actual ??
				d.members.filter(id => {
					const c = item(s, id).custody;
					return c?.type === "drain" && c.operation === d.id;
				});
			for (const id of [...ids].reverse())
				settle(s, [id], {
					type: "enqueue",
					origin: {
						queue: item(s, id).queueReturn?.queue ?? (d.queue === "irc" ? "aside" : d.queue),
						kind: item(s, id).queueKind,
						index: 0,
					},
					front: true,
				});
			d.complete = true;
			break;
		}
		case "resolve-interrupt": {
			const parked = s.queues.nextTurn.filter(id => rawItem(s, id).provenance?.kind === "advisor-card");
			parked.forEach((id, order) =>
				settle(s, [id], {
					type: "custody",
					custody: { type: "extracted", operation: "resolve-advisor-tail", order },
				}),
			);
			for (const { id, outcome } of event.outcomes) {
				if (outcome === "preserve") {
					if (s.run?.streaming)
						settle(s, [id], {
							type: "enqueue",
							origin: { queue: "nextTurn", kind: item(s, id).queueKind, index: s.queues.nextTurn.length },
						});
					else settle(s, [id], { type: "preserve-advisor" });
				} else if (outcome === "record") {
					s.proof.fold = [...(s.proof.fold ?? []), id];
					settle(s, [id], {
						type: "record",
						ids: event.outcomes.filter(x => x.outcome === "record").map(x => x.id),
					});
				} else {
					settle(s, [id], {
						type: "enqueue",
						origin: { queue: "followUp", kind: null, index: s.queues.followUp.length },
					});
					settle(s, [id], { type: "interrupt-clear-mark" });
					if (outcome === "held") settle(s, [id], { type: "refusal", generation: s.generation });
				}
				s.abortStranded = s.abortStranded.filter(x => x !== id);
				s.interruptWithdrawn = s.interruptWithdrawn.filter(x => x !== id);
			}
			break;
		}
		case "entry": {
			if (s.items.some(i => i.id === event.id)) throw new Error(`Item identity reused ${event.id}`);
			const parent = event.parent ? rawItem(s, event.parent) : null,
				p = parent ? inspect(parent) : null,
				kind = p?.originKind ?? (event.kind === "auto-continue" ? "automatic" : event.kind);
			const held = p
				? p.heldGeneration
				: s.holding && kind === "automatic" && !event.yieldOutside
					? s.generation
					: null;
			s.items.push({
				rollover: event.rollover && { ...event.rollover },
				form: event.form ? structuredClone(event.form) : undefined,
				submission: event.submission
					? {
							...structuredClone(event.submission),
							throwOnDrop: !!event.submission.throwOnDrop,
							queued: 0,
							admitted: 0,
							ended: false,
						}
					: undefined,
				queueStamp: null,
				peer: event.peer ?? false,
				receipt: event.receipt ?? false,
				receiptState: event.receipt ? "pending" : "none",
				yieldOutside: event.yieldOutside ?? false,
				skipIdle: event.skipIdle ?? false,
				id: event.id,
				recordId: event.id,
				rawText: event.rawText ?? event.id,
				chipText: event.chipText ?? event.rawText ?? event.id,
				customType: event.customType ?? (event.hiddenCompanion ? "session-agent-notice" : null),
				originKind: kind,
				role: event.role ?? "input",
				entryGeneration: p?.entryGeneration ?? s.generation,
				content: event.content ?? "user",
				source: event.source ?? "direct",
				attribution: event.attribution ?? null,
				display: event.display ?? event.source !== "hidden-context",
				provenance: null,
				fate: {
					setupGuard: entrySetupGuard(s, event),
					triggerTurn: event.triggerTurn,
					tag: held !== null ? "held" : kind === "automatic" ? "automatic" : "entry",
					phase: "setup",
					transcript: p?.transcriptGeneration ?? s.transcriptGeneration,
					origin: null,
					hold: held,
					reentry: p?.resetQueued ?? false,
					custody: { type: "entered" },
				},
				deliveries: 0,
				carriedCount: 0,
				recorded: false,
				touchedGenerations: p ? [...p.touchedGenerations] : [],
			});
			break;
		}
		case "derived": {
			if (s.items.some(i => i.id === event.id)) throw new Error(`Item identity reused ${event.id}`);
			if (isRunDerived(event)) {
				applyRunDerived(s, event);
				break;
			}
			const owner = item(s, event.owner),
				sideOutput = event.producer ? operation(s, event.producer) : null;
			s.items.push({
				queueStamp: null,
				peer: false,
				receipt: false,
				receiptState: "none",
				yieldOutside: false,
				skipIdle: false,
				id: event.id,
				recordId: event.id,
				rawText: event.id,
				chipText: event.id,
				customType: event.customType ?? null,
				originKind: "automatic",
				role: "input",
				entryGeneration: owner.entryGeneration,
				content: event.content ?? "custom",
				source: "direct",
				attribution: "agent",
				display: event.display,
				provenance: {
					directSetup:
						!event.producer && owner.role === "input" && owner.source === "direct" && owner.setupOpen
							? true
							: undefined,
					placement: owner.custody?.type === "delivery" ? "preparation" : "turn",
					owner: event.owner,
					operation: event.producer ?? null,
					kind: event.kind,
					expiry: event.expiry,
				},
				fate: {
					tag: "derived",
					phase: "ready",
					transcript: sideOutput ? s.transcriptGeneration : owner.transcriptGeneration,
					origin: null,
					hold: null,
					reentry: false,
					custody: { type: "entered" },
				},
				deliveries: 0,
				carriedCount: 0,
				recorded: false,
				touchedGenerations: [],
			});
			const refusal = owner.derivedInvalidated ?? (owner.kind === "held" ? owner.heldGeneration : null);
			if (refusal !== null) settle(s, [event.id], { type: "refusal", generation: refusal });
			if (sideOutput?.possiblyDiscardOutput) delete sideOutput.possiblyDiscardOutput;
			if (sideOutput?.discardOutput) settle(s, [event.id], { type: "drop", reason: "stale-side-output" });
			break;
		}
		case "ready":
			for (const observed of event.forms ?? []) rawItem(s, observed.id).form = structuredClone(observed.form);
			settle(s, event.ids, { type: "ready" });
			break;
		case "enqueue":
			{
				const i = rawItem(s, event.id);
				if (i.submission) {
					i.submission.queued++;
					if (event.admitted && !i.submission.admitted) i.submission.admitted++;
				}
			}
			if (event.queue === "yield") {
				const kind = event.kind ?? "",
					registered = s.yieldRegistry.some(r => r.kind === kind);
				if (!registered)
					applySpecial(s, {
						type: "yield-register",
						kind,
						outside: rawItem(s, event.id).yieldOutside,
						skipIdle: rawItem(s, event.id).skipIdle,
					});
				const r = s.yieldRegistry.find(r => r.kind === kind && r.active);
				if (!r) {
					settle(s, [event.id], { type: "drop", reason: "yield-unregistered-enqueue" });
					break;
				}
				rawItem(s, event.id).yieldOutside = r.outside;
				rawItem(s, event.id).skipIdle = r.skipIdle;
			}
			settle(s, [event.id], {
				type: "enqueue",
				origin: { queue: event.queue, kind: event.kind ?? null, index: s.queues[event.queue].length },
			});
			break;
		case "claim": {
			if (event.outcome === "busy") {
				for (const id of [...event.ids].reverse()) {
					const i = item(s, id);
					settle(s, [id], {
						type: "enqueue",
						origin: { queue: i.queueOrigin!, kind: i.queueKind, index: 0 },
						front: true,
					});
				}
				break;
			}
			if (event.admitted)
				for (const id of event.ids) {
					const p = rawItem(s, id).submission;
					if (p && !p.admitted) p.admitted++;
				}
			s.run = {
				client: event.client,
				id: s.nextRunId++,
				exists: false,
				streaming: true,
				refused: false,
				roots: [...event.ids],
				controls: [...(event.controls ?? [])],
				authority: [],
				pending: null,
				prepared: [],
				boundary: [],
				endingInputs: null,
				deferred: [],
			};
			if (event.continuation) {
				const c = s.continuations.find(c => c.id === event.continuation)!;
				c.status = "adopted";
				c.runId = s.run.id;
				for (const i of s.items) {
					const f = open(i.fate);
					if (f && f.tag !== "history" && f.custody.type === "delivery" && f.custody.owner === c.id)
						settle(s, [i.id], { type: "custody", custody: { ...f.custody, runId: s.run.id } });
				}
			}
			const wakes = event.ids.filter(id => {
				const i = item(s, id);
				return i.kind !== "held" && (i.queueOrigin === "yield" || i.queueOrigin === "aside");
			});
			settle(s, wakes, { type: "enqueue", origin: null });
			const direct = event.ids.filter(id => {
				const i = item(s, id);
				return i.role === "input" && !i.derivedFrom && i.queueReturn === null && i.kind !== "held";
			});
			settle(s, direct, { type: "ready" });
			break;
		}
		case "prepare-boundary":
			if (event.outcome === "unbuilt") {
				for (const id of [...event.ids].reverse()) {
					const i = item(s, id);
					settle(s, [id], {
						type: "enqueue",
						origin: { queue: i.queueOrigin!, kind: i.queueKind, index: 0 },
						front: true,
					});
				}
			} else if (s.run) {
				s.run.boundary = [...event.ids];
				event.ids.forEach((id, order) =>
					settle(s, [id], {
						type: "custody",
						custody: { type: "boundary", operation: `boundary:${s.run!.id}`, runId: s.run!.id, order },
					}),
				);
			}
			break;
		case "prepare-batch": {
			const lane = preparationLane(s, event.ids, event.queue),
				p = event.claim ? s.preparations.find(p => p.id === event.claim) : null,
				owner = s.run ? `run:${s.run.id}` : (p?.owner ?? event.continuation!);
			bindContinuation(s, owner);
			const additions = captureCarry(
					s,
					event.claim ?? `batch:${owner}:${s.requests.length}`,
					heldAdditions(before, event.ids),
					event.yieldOutcomes,
				),
				ids = [...event.ids, ...additions];
			if (p) p.status = "committed";
			const sequence = s.nextDelivery++;
			ids.forEach((id, order) =>
				settle(s, [id], {
					type: "custody",
					custody: {
						type: "delivery",
						member:
							event.ids.includes(id) || ["steer", "followUp"].includes(item(s, id).queueReturn?.queue ?? "")
								? "original"
								: "held-addition",
						sequence,
						sent: false,
						operation: event.claim ?? `batch:${owner}:${s.requests.length}`,
						owner,
						runId: s.run?.id ?? null,
						queue: lane,
						order,
					},
				}),
			);
			if (s.run) s.run.prepared = [...new Set([...s.run.prepared, ...ids])];
			break;
		}
		case "refused-batch-withhold":
			settle(s, event.ids, { type: "withhold" });
			break;
		case "side-call":
			if (event.phase === "scope") {
				operation(s, event.id).compaction = structuredClone(event.compaction!);
				break;
			}
			if (event.phase === "session-changed") {
				const op = operation(s, event.id);
				op.sessionInvalidated = true;
				delete op.possiblySessionInvalidated;
				endSide(s, op, "cancelled");
				break;
			}
			if (event.phase === "disposed" || event.phase === "cancelled") {
				endSide(s, operation(s, event.id), "cancelled");
				if (event.kind === "compaction") operation(s, event.id).retrospective = false;
				if (event.kind === "branch-summary") operation(s, event.id).summaryClosed = true;
				break;
			}
			if (event.phase === "finish") {
				endSide(s, operation(s, event.id), "sent");
				break;
			}
			if (event.kind === "compaction" && event.compactionOwner === "manual")
				for (const old of s.sides.filter(
					op => op.kind === "compaction" && op.compactionRoute === "speculative" && op.roundPhase !== "finished",
				)) {
					for (const r of s.requests.filter(r => r.sideId === old.id && r.status === "started"))
						settleRequest(s, r, "stopped");
					endSide(s, old, "cancelled");
				}
			if (s.sides.some(op => op.id === event.id)) throw new Error(`Side identity reused ${event.id}`);
			s.sides.push({
				compaction: event.compaction && structuredClone(event.compaction),
				compactionInput: event.kind === "compaction" ? [...s.providerHistory] : undefined,
				branch: event.branch && [...event.branch],
				recordContext:
					event.kind === "ephemeral-turn" ? [...(event.recordContext ?? ephemeralRecords(s))] : undefined,
				context: event.cacheRequest
					? [...request(s, event.cacheRequest).context]
					: event.kind === "cache-warm" || event.kind === "ttsr-judge"
						? []
						: (event.kind === "branch-summary"
								? s.transcript
								: event.kind === "ephemeral-turn"
									? ephemeralInput(s)
									: s.providerHistory
							).filter(id => {
								const i = item(s, id);
								return !sideInputHeld(s, id) && (i.heldGeneration === null || i.carriedCount > 0);
							}),
				compactionRoute: event.compactionRoute,
				compactionOwner: event.kind === "compaction" ? event.compactionOwner : undefined,
				roundPhase: "between",
				multiRound: event.multiRound,
				rounds: 0,
				id: event.id,
				...(event.startedDisposed !== undefined ? { startedDisposed: event.startedDisposed } : {}),
				...(s.disposed && event.kind === "compaction" && event.startedDisposed === false
					? { retrospective: true }
					: {}),
				kind: event.kind,
				call: event.call,
				closingSource: event.closingSource,
				owner: event.owner ?? null,
				ownerScope: event.owner
					? s.run && [...s.run.roots, ...s.run.controls, ...s.run.authority.map(a => a.id)].includes(event.owner)
						? "run"
						: "setup"
					: undefined,
				status: "pending",
				refusalGeneration: null,
			});
			break;
		case "model-call-start": {
			if (s.requests.some(r => r.id === event.id)) throw new Error(`Request identity reused ${event.id}`);
			if (event.target !== "side") {
				const uncaptured = event.ids.filter(id => {
					const f = open(rawItem(s, id).fate);
					return (
						f &&
						f.tag !== "history" &&
						f.hold !== null &&
						!f.carry &&
						!["steer", "followUp"].includes(f.origin?.queue ?? "")
					);
				});
				if (uncaptured.length) captureCarry(s, `request:${event.id}`, uncaptured);
			}
			const sideOp = event.target === "side" ? operation(s, event.sideId!) : null;
			if (sideOp) delete sideOp.possiblySessionInvalidated;
			const controls =
				event.target !== "side"
					? (s.run?.controls ?? []).filter(
							id => !item(s, id).activated && stamped(item(s, id)) && !frozenIds(s).has(id),
						)
					: [];
			const newStamps = [...event.ids, ...controls].map(id => stamp(item(s, id)));
			const owners =
				event.target === "side"
					? []
					: newStamps.filter(e => e.valid && e.authority === "explicit" && !item(s, e.id).derivedFrom);
			const deferredOwners =
				event.target === "run"
					? (s.run?.deferred ?? [])
							.filter(d => d.ids.some(id => item(s, id).place !== "gone" && !item(s, id).carriedCount))
							.map(d => ({
								owner: {
									...stamp(item(s, d.owner)),
									valid: !!s.run?.authority.some(
										a => a.id === d.owner && a.valid && a.authority === "explicit",
									),
								},
								ids: [...d.ids],
							}))
					: [];
			const authority = sideOp
				? sideOp.owner
					? [
							{
								...stamp(item(s, sideOp.owner)),
								valid:
									(sideOp.status === "pending" ||
										(!!(sideOp.multiRound || sideOp.compaction) && sideOp.status === "sent")) &&
									stamped(item(s, sideOp.owner)) &&
									item(s, sideOp.owner).derivedInvalidated === null &&
									((sideOp.ownerScope !== "run" &&
										item(s, sideOp.owner).setupOpen &&
										![...(s.run?.roots ?? []), ...(s.run?.controls ?? [])].includes(sideOp.owner)) ||
										(sideOp.ownerScope !== "setup" &&
											!!s.run &&
											!s.run.refused &&
											(s.run.roots.includes(sideOp.owner) ||
												s.run.authority.some(e => e.id === sideOp.owner)))),
							},
						]
					: []
				: s.run && !s.run.refused
					? [
							...newStamps,
							...s.run.authority,
							...event.ids
								.filter(id => derivedAuthority(s, item(s, id)))
								.map(id => stamp(item(s, item(s, id).derivedFrom!))),
						]
					: [];
			const eligible = s.items
				.map(inspect)
				.filter(
					i =>
						i.role === "input" &&
						i.heldGeneration !== null &&
						!i.carriedCount &&
						i.ready &&
						i.place !== "gone" &&
						!frozenIds(s).has(i.id) &&
						(owners.some(e => e.entryGeneration >= i.heldGeneration!) ||
							deferredOwners.some(d => d.ids.includes(i.id) && d.owner.entryGeneration >= i.heldGeneration!)),
				)
				.map(i => ({ id: i.id, heldGeneration: i.heldGeneration! }));
			const wire = event.ids.map(id => [id]);
			for (const batch of s.carryBatches)
				for (const group of batch.wire) {
					const own = group.filter(id => event.ids.includes(id));
					if (own.length > 1) {
						const at = wire.findIndex(g => g.includes(own[0]));
						if (at >= 0) {
							for (let n = wire.length - 1; n >= 0; n--)
								if (wire[n].some(id => own.includes(id))) wire.splice(n, 1);
							wire.splice(at, 0, own);
						}
					}
				}
			for (const drain of s.boundaryDrains)
				for (const group of drain.wire) {
					const own = group.filter(id => event.ids.includes(id));
					if (own.length > 1) {
						const at = wire.findIndex(g => g.includes(own[0]));
						if (at >= 0) {
							for (let n = wire.length - 1; n >= 0; n--)
								if (wire[n].some(id => own.includes(id))) wire.splice(n, 1);
							wire.splice(at, 0, own);
						}
					}
				}
			const r: Request = {
				stream: event.stream,
				previousSummary: event.previousSummary,
				transport: event.observeTransport ? initialTransport() : undefined,
				forms: providerForms(s, event.context),
				wire,
				id: event.id,
				target: event.target,
				sideId: event.sideId,
				runId: event.target === "side" ? null : (s.run?.id ?? null),
				ids: [...event.ids],
				context: [...event.context],
				recordContext: event.recordContext && [...event.recordContext],
				staleToolResults: event.staleToolResults && [...event.staleToolResults],
				includeInterruptedThinking: event.includeInterruptedThinking,
				controls,
				hold: s.holding,
				transcriptGeneration: s.transcriptGeneration,
				viewGeneration: s.transcriptGeneration,
				...(event.target === "side"
					? {
							sessionId: s.session.id,
							startedDisposed: event.startedDisposed ?? s.disposed,
							...(sideOp?.kind === "dispose-closing" ? { disposeOwner: sideOp.call } : {}),
						}
					: {}),
				authority,
				owners,
				eligible,
				deferredOwners,
				deferHeld: !!event.deferHeld,
				inputOrigins: event.ids.map(id => {
					const i = item(s, id),
						q = queues.find(q => s.queues[q].includes(id)) ?? i.queueReturn?.queue ?? i.queueOrigin;
					return {
						id,
						queue: q,
						queueKind: i.queueKind,
						index: q ? Math.max(0, s.queues[q].indexOf(id), i.queueReturn?.index ?? 0) : -1,
					};
				}),
				markers: [...new Set([...event.context, ...event.ids, ...eligible.map(h => h.id)])].map(id => {
					const i = item(s, id);
					return {
						id,
						heldGeneration: i.heldGeneration,
						carriedBefore: i.carriedCount,
						role: i.role,
						ready: i.ready,
						content: i.content,
						liveFits: i.content === "user" && s.queues.steer.includes(id),
						derivedValid:
							i.derivedFrom && !i.deliveries && !s.transcript.includes(id) ? derivedAvailable(s, i) : null,
						inPlace: s.transcript.includes(id),
					};
				}),
				ownGenerations: newStamps.filter(e => e.valid && e.authority === "own").map(e => e.entryGeneration),
				status: "started",
				refusalGeneration: null,
				resends: 0,
				refusalHolds: [],
				abortedBeforeStart: false,
				settled: false,
			};
			if (sideOp) {
				if (sideOp.context === undefined) sideOp.context = [...event.context];
				sideOp.roundPhase = "in-flight";
				if (sideOp.multiRound || sideOp.compaction || sideOp.retrospective) sideOp.status = "pending";
			}
			s.requests.push(r);
			s.proof.request = r.id;
			settle(s, [...event.ids, ...controls], { type: "reserve", request: r.id });
			if (s.run && event.target !== "side") s.run.context = [...event.context];
			if (s.run && event.target !== "side") {
				settle(s, [...s.run.roots, ...s.run.controls, ...event.ids], { type: "close-setup" });
				s.run.exists = true;
				s.run.pending = r.id;
				s.run.prepared = [];
				s.run.boundary = [];
				s.run.endingInputs = null;
			}
			break;
		}
		case "reply-record":
			applyReply(s, event);
			break;
		case "resend": {
			const r = request(s, event.request);
			r.resends++;
			s.proof.request = r.id;
			s.proof.resend = true;
			break;
		}
		case "request-written":
			applyWritten(s, event);
			break;
		case "input-settled":
			applyInputSettlement(s, event);
			break;
		case "terminal-record":
			break;
		case "record-saved":
			applySavedInput(s, event);
			break;
		case "payload-sent":
			if (applyTransport(request(s, event.request), event)) break;
			s.proof.actual = { request: event.request, context: [...event.context] };
			const liveRecords = request(s, event.request).ids.filter(id => {
				const i = item(s, id),
					f = open(rawItem(s, id).fate);
				return i.deliveries > 0 && !i.recorded && f && f.tag !== "history" && f.custody.type === "live";
			});
			settle(s, liveRecords, { type: "record", ids: liveRecords });
			break;
		case "live-accept": {
			const r = request(s, event.request);
			settle(s, r.ids, { type: "accept-live", request: r });
			r.status = "accepted";
			s.proof.acceptance = r.id;
			s.proof.actual = { request: r.id, context: [...event.context] };
			if (s.run) {
				s.run.pending = null;
				for (const a of r.authority)
					if (a.valid && !s.run.authority.some(x => x.id === a.id)) s.run.authority.push({ ...a });
				for (const a of r.owners)
					s.run.deferred.push({
						owner: a.id,
						ids: r.eligible.filter(h => a.entryGeneration >= h.heldGeneration).map(h => h.id),
					});
			}
			break;
		}
		case "take": {
			const r = request(s, event.request);
			s.proof.actual = { request: r.id, context: event.context ? [...event.context] : null };
			if (r.status === "accepted" && r.resends > 0) {
				r.resends--;
				break;
			}
			settle(
				s,
				[
					...new Set([
						...r.ids,
						...(before.conversation.acceptedEmissions ?? []).filter(p => p.request === r.id).flatMap(p => p.ids),
					]),
				],
				{ type: "accept", request: r },
			);
			settle(s, r.controls, { type: "activate" });
			r.status = "accepted";
			s.proof.acceptance = r.id;
			if (r.target === "side") {
				const op = operation(s, r.sideId!);
				if (op.kind === "branch-summary" && op.summaryAbort && op.status === "cancelled") break;
				op.rounds = (op.rounds ?? 0) + 1;
				if (op.multiRound || op.retrospective || (op.compaction && op.compaction.strategy !== "native")) {
					const active = s.requests.some(q => q.sideId === op.id && q.status === "started");
					op.status = active ? "pending" : "sent";
					op.roundPhase = active ? "in-flight" : "between";
				} else endSide(s, op, "sent");
			} else if (s.run && s.run.id === r.runId) {
				if (!s.run.refused)
					for (const e of r.authority)
						if (e.valid && !s.run.authority.some(g => g.id === e.id)) s.run.authority.push({ ...e });
				if (s.run.pending === r.id) s.run.pending = null;
				s.run.deferred = s.run.deferred.filter(d => !d.ids.every(id => r.ids.includes(id)));
				if (r.target === "live" && !s.run.refused)
					for (const e of r.owners)
						s.run.deferred.push({
							owner: e.id,
							ids: r.eligible
								.filter(h => e.entryGeneration >= h.heldGeneration && !r.ids.includes(h.id))
								.map(h => h.id),
						});
				if (
					[...r.owners, ...r.deferredOwners.map(d => d.owner)].some(e => e.entryGeneration >= s.generation) &&
					!s.items
						.map(inspect)
						.some(
							i =>
								i.role === "input" &&
								i.heldGeneration !== null &&
								!i.carriedCount &&
								i.ready &&
								i.place !== "gone",
						)
				) {
					settle(
						s,
						s.items.filter(i => i.role === "control" && inspect(i).kind === "held").map(i => i.id),
						{ type: "spend" },
					);
					s.holding = false;
				}
			}
			break;
		}
		case "fold":
			if (event.disposition !== "observe") {
				if (event.disposition === "record") {
					s.proof.fold = [...event.ids];
					s.interruptWithdrawn = s.interruptWithdrawn.filter(id => !event.ids.includes(id));
					s.abortStranded = s.abortStranded.filter(id => !event.ids.includes(id));
				}
				const moving =
					event.disposition === "withdraw" &&
					["advisor-extract", "interrupt-extract", "irc-unauthorized"].includes(event.route ?? "");
				if (moving) {
					for (const id of event.ids) {
						const i = item(s, id);
						settle(s, [id], {
							type: "enqueue",
							origin: {
								queue: event.route === "irc-unauthorized" ? "followUp" : (i.queueOrigin ?? "followUp"),
								kind: i.queueKind,
								index: 0,
							},
						});
					}
					if (event.route === "interrupt-extract")
						s.abortStranded = [...new Set([...s.abortStranded, ...event.ids])];
				} else
					settle(
						s,
						event.ids,
						event.disposition === "record" ? { type: "record", ids: event.ids } : { type: "withdraw" },
					);
				if (event.disposition === "withdraw" && !moving) expireOwned(s, event.ids);
			}
			break;
		case "refusal": {
			if (event.accepted === false || event.kind === "classifier") break;
			if (event.source === "memory" && event.target === "side") {
				endSide(s, operation(s, event.sideId!), "refused");
				break;
			}

			if ((event.target === "run" || event.target === "claim") && s.run && !s.run.pending)
				s.run.endingInputs = earlyInputIds(s);
			if ((event.target === "run" || event.target === "claim") && s.run) {
				const accepted = s.items
					.map(inspect)
					.filter(
						i => i.custody?.type === "live" && i.custody.runId === s.run!.id && i.deliveries > 0 && !i.recorded,
					)
					.map(i => i.id);
				settle(s, accepted, { type: "record", ids: accepted });
			}
			if (event.target === "run" || event.target === "claim")
				for (const d of s.boundaryDrains)
					if (!d.complete && d.runId === s.run?.id && d.refusalAt === null) d.refusalAt = d.cursor;
			const generation = ++s.generation;
			s.holding = true;
			if ((event.target === "run" || event.target === "claim") && s.run) recordDirect(s, s.run.roots);
			if ((event.target === "run" || event.target === "claim") && s.run?.boundary.length) {
				const ids = s.run.boundary.filter(id => {
					const i = item(s, id);
					return i.queueReturn?.queue === "yield" && i.kind !== "held" && !i.provenance;
				});
				settle(s, ids, { type: "record", ids });
			}
			if ((event.target === "run" || event.target === "claim") && s.run?.pending) {
				const ids = boundaryYieldIds(s, request(s, s.run.pending));
				settle(s, ids, { type: "record", ids });
			}
			const touched = new Set<string>();
			if (event.target === "claim" && event.preparation) {
				const p = s.preparations.find(p => p.id === event.preparation)!;
				for (const id of claimIds(s, p.queue)) {
					const c = item(s, id).custody;
					if (c?.type === "claim" && c.operation === p.id) touched.add(id);
				}
			}
			if ((event.target === "run" || event.target === "claim") && s.run) {
				for (const p of s.preparations)
					if (p.status === "claimed" && p.runId === s.run.id)
						for (const id of claimIds(s, p.queue)) touched.add(id);
				for (const id of [...s.run.roots, ...s.run.controls, ...s.run.prepared, ...s.run.boundary]) touched.add(id);
				if (s.run.pending) for (const id of request(s, s.run.pending).ids) touched.add(id);
				for (const d of s.run.deferred) for (const id of d.ids) touched.add(id);
				s.run.refused = true;
			}
			if (event.target === "side") {
				const op = operation(s, event.sideId!);
				op.refusalGeneration = generation;
				for (const i of s.items)
					if (i.provenance?.operation === op.id && !i.deliveries && !inspect(i).vanished) touched.add(i.id);
			}
			const expiring = new Set(
				(event.target === "run" || event.target === "claim") && s.run
					? [...s.run.roots, ...s.run.controls, ...s.run.authority.map(e => e.id)]
					: [],
			);
			const affected = new Set(
				s.items
					.map(inspect)
					.filter(
						i =>
							!i.deliveries &&
							!i.vanished &&
							(i.runOwner === undefined || (s.run?.id === i.runOwner && s.run.refused)) &&
							(touched.has(i.id) ||
								i.kind === "held" ||
								(i.originKind === "automatic" &&
									!(i.queueReturn?.queue === "yield"
										? (s.yieldRegistry.find(r => r.active && r.kind === i.queueKind)?.outside ??
											i.yieldOutside)
										: i.yieldOutside) &&
									i.custody?.type !== "drain" &&
									!i.derivedFrom &&
									i.heldGeneration === null &&
									!s.transcript.includes(i.id))),
					)
					.map(i => i.id),
			);
			for (const i of s.items.map(inspect))
				if (
					i.derivedFrom &&
					!i.deliveries &&
					!i.vanished &&
					(touched.has(i.id) ||
						touched.has(i.derivedFrom) ||
						(!s.transcript.includes(i.id) && (affected.has(i.derivedFrom) || expiring.has(i.derivedFrom))))
				)
					affected.add(i.id);
			// Owner authority ends even when its already-delivered history remains in place.
			for (const id of expiring) settle(s, [id], { type: "refusal", generation });
			for (const id of affected) {
				if (touched.has(id) && rawItem(s, id).originKind !== "automatic")
					rawItem(s, id).touchedGenerations.push(generation);
				settle(s, [id], { type: "refusal", generation });
				const i = item(s, id);
				if (
					i.ready &&
					i.role === "input" &&
					i.custody?.type === "entered" &&
					!s.transcript.includes(id) &&
					!frozenIds(s).has(id) &&
					!queues.some(q => s.queues[q].includes(id))
				) {
					const f = open(rawItem(s, id).fate);
					if (f && f.tag !== "history")
						settle(s, [id], {
							type: "enqueue",
							origin: f.origin ?? { queue: "followUp", kind: null, index: s.queues.followUp.length },
						});
				}
			}
			for (const r of s.requests)
				if (r.status === "started") {
					r.refusalGeneration = generation;
					for (const id of [...r.ids, ...r.controls])
						if (affected.has(id)) r.refusalHolds.push({ id, generation });
				}
			if (event.target === "side") endSide(s, operation(s, event.sideId!), "refused");
			if (event.target === "claim" && event.preparation && !s.run) releasePreparation(s, event.preparation);
			if ((event.target === "run" || event.target === "claim") && s.run) {
				for (const p of s.preparations.filter(p => p.status === "claimed" && p.runId === s.run!.id))
					releasePreparation(s, p.id);
				expireOwned(s, [...s.run.roots, ...s.run.controls, ...s.run.authority.map(e => e.id)]);
				s.run.authority = [];
				s.run.deferred = [];
			}
			break;
		}
		case "turn-end-before-permission":
			if (event.stopCause === "withdrawn") {
				applyWithdrawalStop(s, event);
				break;
			}
			{
				const live = s.items
					.map(inspect)
					.filter(i => i.custody?.type === "live" && i.custody.runId === s.run?.id && i.deliveries && !i.recorded)
					.map(i => i.id);
				settle(s, live, { type: "record", ids: live });
			}
			if (!s.run?.refused)
				settle(
					s,
					event.ids.filter(id => !item(s, id).deliveries),
					{ type: "early-end", outcome: event.outcome, recorded: event.recorded },
				);
			if (event.stopCause === "hold") markHoldStopped(s, [...new Set([...(s.run?.roots ?? []), ...event.ids])]);
			if (s.run) {
				if (s.run.refused)
					for (const id of [...s.run.prepared].reverse()) {
						const i = item(s, id);
						if (!i.deliveries && !i.recorded && !i.provenance && !i.vanished) settle(s, [id], { type: "return" });
					}
				s.run.prepared = [];
				const irc = s.run.boundary.filter(id => {
					const i = item(s, id),
						q = i.queueReturn?.queue;
					return s.run!.refused && (q === "aside" || q === "interrupt") && !i.recorded;
				});
				settle(s, irc, { type: "irc-refused-return", generation: s.generation });
				s.run.boundary = [];
				s.run.streaming = false;
			}
			break;
		case "request-stop":
		case "request-end":
			if (event.type === "request-end" && event.noStartRetry) {
				const r = request(s, event.request);
				r.status = "failed";
				r.settled = true;
				if (s.run?.pending === r.id) s.run.pending = null;
			} else if (
				event.type === "request-end" &&
				event.outcome === "failed" &&
				request(s, event.request).stream === "short-summary"
			) {
				const r = request(s, event.request);
				r.status = "failed";
				r.settled = true;
				const op = operation(s, r.sideId!);
				op.status = "sent";
				op.roundPhase = "between";
			} else if (event.type === "request-end" && event.contextOverflow) {
				const r = request(s, event.request);
				r.status = "failed";
				r.settled = true;
				r.contextOverflow = true;
				const op = operation(s, r.sideId!);
				op.status = s.requests.some(q => q.sideId === op.id && q.status === "started") ? "pending" : "sent";
				op.roundPhase = op.status === "pending" ? "in-flight" : "between";
			} else settleRequest(s, request(s, event.request), event.type === "request-end" ? event.outcome : "stopped");
			if (event.type === "request-end" && event.stopCause === "hold")
				markHoldStopped(s, [...new Set([...(s.run?.roots ?? []), ...request(s, event.request).ids])]);
			break;
		case "abort-requested": {
			cancelSetups(s, event);
			s.abortBarrier = {
				runId: s.run?.id ?? null,
				phase: s.run ? "loop" : "call",
				target: event.target === "all" ? "all" : "run",
				cause: event.cause,
				userInterrupt: event.userInterrupt,
			};
			if (s.run) {
				s.abortStranded = [...new Set([...s.abortStranded, ...s.interruptWithdrawn])];
			}
			for (const op of s.sides)
				if (
					op.roundPhase !== "finished" &&
					(op.status === "pending" || op.status === "sent") &&
					sideAbortSelected(event, op)
				) {
					for (const r of s.requests.filter(
						r => op.kind !== "branch-summary" && r.sideId === op.id && r.status === "started",
					))
						settleRequest(s, r, "stopped");
					if (op.kind === "branch-summary") op.summaryAbort ??= "cancelled";
					endSide(s, op, "cancelled");
				}
			break;
		}
		case "abort-completed":
			s.abortBarrier = undefined;
			break;
		case "run-end":
			endRun(s);
			break;
		case "abort": {
			if (abortImmediate(before, event)) cancelSetups(s, event);
			if ((event.target ?? "all") !== "sides" && s.run)
				s.abortStranded = [...new Set([...s.abortStranded, ...s.interruptWithdrawn])];
			const drop = [...(event.drop ?? [])];
			for (const i of s.items)
				if (
					i.provenance &&
					drop.includes(i.provenance.owner) &&
					!i.deliveries &&
					!s.transcript.includes(i.id) &&
					!drop.includes(i.id)
				)
					drop.push(i.id);
			if ((event.target ?? "all") !== "sides") {
				endRun(s, drop, true);
			}
			if (abortImmediate(before, event) && ((event.target ?? "all") !== "run" || event.cause === "session-abort"))
				for (const op of s.sides)
					if (
						op.roundPhase !== "finished" &&
						(op.status === "pending" || op.status === "sent") &&
						sideAbortSelected(event, op)
					) {
						if (op.kind === "branch-summary") op.summaryAbort ??= "cancelled";
						for (const r of s.requests.filter(
							r => op.kind !== "branch-summary" && r.sideId === op.id && r.status === "started",
						))
							settleRequest(s, r, "stopped");
						endSide(s, op, "cancelled");
					}
			settle(s, drop, { type: "drop", reason: "abort" });
			if (s.abortBarrier) s.abortBarrier.phase = "tail";
			break;
		}
		case "abort-stranded": {
			const ids = [...event.ids];
			if (event.outcome === "record") {
				s.proof.fold = ids;
				settle(s, ids, { type: "record", ids });
			} else {
				settle(s, ids, {
					type: "enqueue",
					origin: { queue: "followUp", kind: null, index: s.queues.followUp.length },
				});
				if (event.outcome === "held") settle(s, ids, { type: "refusal", generation: s.generation });
			}
			s.interruptWithdrawn = s.interruptWithdrawn.filter(id => !ids.includes(id));
			s.abortStranded = s.abortStranded.filter(id => !ids.includes(id));
			break;
		}
		case "abort-queues":
			if (event.cause === "user-interrupt")
				s.interruptWithdrawn = [...new Set([...s.interruptWithdrawn, ...interruptSets(s).retain])];
			settle(s, event.ids, {
				type: "drop",
				reason: event.cause === "user-interrupt" ? "person-withdrawal-or-hidden-drop" : "session-stop-continuation",
			});
			break;
		case "compact-history": {
			const id = event.summary;
			s.items.push({
				queueStamp: null,
				peer: false,
				receipt: false,
				receiptState: "none",
				yieldOutside: false,
				skipIdle: false,
				id,
				recordId: id,
				rawText: id,
				chipText: id,
				customType: null,
				originKind: "automatic",
				role: "input",
				entryGeneration: s.generation,
				content: "custom",
				source: "direct",
				attribution: "agent",
				display: true,
				provenance: null,
				fate: {
					tag: "automatic",
					phase: "ready",
					transcript: s.transcriptGeneration,
					origin: null,
					hold: null,
					reentry: false,
					custody: { type: "entered" },
				},
				deliveries: 0,
				carriedCount: 0,
				recorded: false,
				touchedGenerations: [],
			});
			settle(s, [id], { type: "record", ids: [id] });
			s.entryHistory[s.entryHistory.length - 1] = {
				type: "compaction",
				archived: event.archived && [...event.archived],
				recordKept: event.recordKept && [...event.recordKept],
				id,
				recordId: id,
				firstKept: event.kept.find(id => !providerOnlyMode(rawItem(s, id))) ?? null,
				coveredThrough: event.coveredThrough ?? null,
				rollover: event.rollover ?? null,
				replay: event.replayBudget === undefined ? undefined : rolloverReplay(before, event),
			};
			break;
		}
		case "transcript-reset": {
			cancelSetups(s, event);
			const sideOwned = (id: string) => s.sides.some(op => op.roundPhase !== "finished" && op.owner === id);
			if (!resetIsLive(s, event)) {
				for (const p of s.preparations.filter(p => p.status === "claimed")) releasePreparation(s, p.id);
				for (const c of s.continuations) if (c.status === "preparing") c.status = "cancelled";
				stopTranscriptRequests(s, true);
				endRun(s, [], true);
				if (!event.rollback)
					expireOwned(
						s,
						s.items.filter(i => !sideOwned(i.id)).map(i => i.id),
					);
			}
			for (const op of s.sides) {
				const effect = sideResetEffect(before, event, op);
				if (effect === "cancel") {
					for (const r of s.requests.filter(r => r.sideId === op.id && r.status === "started"))
						settleRequest(s, r, "stopped");
					endSide(s, op, "cancelled");
					if (op.owner && rawItem(s, op.owner).role === "control") settle(s, [op.owner], { type: "spend" });
					if (op.owner && rawItem(s, op.owner).role === "input")
						settle(s, [op.owner], { type: "cancel-setup", possible: false });
				} else if (effect === "invalidate") op.sessionInvalidated = true;
				else if (effect === "discard-output") op.discardOutput = true;
				else if (effect === "possibly-invalidate") op.possiblySessionInvalidated = true;
				else if (effect === "possibly-discard-output") op.possiblyDiscardOutput = true;
			}
			applyReset(s, event, before);
			break;
		}
	}
	// The provenance closure calls the same writer; it cannot rewrite ended fates or history.
	for (const i of s.items)
		if (i.provenance && !i.deliveries && !s.transcript.includes(i.id) && item(s, i.provenance.owner).vanished)
			settle(s, [i.id], { type: "drop", reason: "owner" });
	if (before.wake.transitioning && event.type !== "wake-gate")
		s.wake.transitionRecords = [
			...new Set([...before.wake.transitionRecords, ...s.transcript.filter(id => !before.transcript.includes(id))]),
		];
	syncHidden(s, event, before);
	restoreCarryPositions(s);
	settleTtsr(s);
	s.entryHistory = s.entryHistory.filter(e => s.transcript.includes(e.id));
	for (const e of s.entryHistory)
		if (!s.historyArchive.some(old => old.recordId === e.recordId)) s.historyArchive.push({ ...e });
	if ((event.type === "transcript-reset" && !event.rollback) || event.type === "compact-history")
		settle(s, activeProviderModes(s), { type: "drop", reason: "mode-history-rebuild" });
	s.providerHistory = projectProviderModes(s, projectEntries(s.entryHistory).provider);
	syncRewind(s, event);
	syncDrivenCalls(s, event);
	syncInterrupt(s, event, before);
	syncConversation(s, event, before);
	if (event.type === "acceptance-restored" || event.type === "chain-repaired") {
		s.proof.history!.retained = [...s.transcript];
		s.providerHistory = projectProviderModes(s, projectEntries(s.entryHistory).provider);
	}
	if (event.type === "input-emitted") {
		s.entryHistory = s.entryHistory.filter(e => s.transcript.includes(e.id));
		s.providerHistory = projectProviderModes(s, projectEntries(s.entryHistory).provider);
	}
	syncJournal(s, event, before);
	applyDisposal(s, event);
	if (event.type === "driven-call-end" && s.disposal?.call === event.call) {
		s.proof.history = {
			before: [...before.transcript],
			mode: "reset",
			removed: [...before.transcript],
			retained: [],
		};
	}
	for (const e of s.chronologicalEntryHistory ?? [])
		if (s.items.some(i => i.recordId === e.recordId) && !s.historyArchive.some(old => old.recordId === e.recordId))
			s.historyArchive.push({ ...e });
	return s;
}

function recordRouteFits(s: State, event: Extract<Event, { type: "fold" }>): boolean {
	if (
		!event.route ||
		!recordRoutes.includes(event.route as RecordRoute) ||
		!event.ids.length ||
		new Set(event.ids).size !== event.ids.length
	)
		return false;
	const inputs = event.ids.map(id => item(s, id));
	const idle = () => !s.run?.streaming;
	const custom = (i: Observation) => i.source === "custom-message" && i.content === "custom" && !i.provenance;
	const aside = (i: Observation) => i.queueOrigin === "aside" && !i.provenance;
	const guide = (i: Observation) => i.source === "eval-guide" && !i.provenance && i.queueOrigin === null;
	switch (event.route) {
		case "idle-yield":
			return (
				idle() &&
				inputs.some(i => i.queueOrigin === "yield") &&
				inputs.every(i => (i.queueOrigin === "yield" && !i.skipIdle) || guide(i))
			);
		case "prompt-idle":
			return idle() && inputs.every(i => aside(i) || (i.queueOrigin === "yield" && !i.skipIdle) || guide(i));
		case "stranded-plan":
			return idle() && inputs.every(aside);
		case "stranded-interrupt":
			return idle() && inputs.every(i => aside(i) && i.source !== "irc-peer");
		case "advisor-preserve":
			return inputs.every(i => i.provenance?.kind === "advisor-card" && ownerSupportsRecord(s, rawItem(s, i.id)));
		case "user-wake-error":
		case "user-wake-cancel":
			return (
				idle() &&
				inputs.length === 1 &&
				inputs[0].source === "user-wake" &&
				(inputs[0].originKind === "explicit" || inputs[0].attribution === "user") &&
				!inputs[0].provenance &&
				inputs[0].queueOrigin === null
			);
		case "custom-next-turn":
			return idle() && inputs.every(i => custom(i) && (i.queueOrigin === null || i.queueOrigin === "nextTurn"));
		case "custom-aside-plan":
		case "custom-aside-interrupt":
			return idle() && inputs.every(i => custom(i) && (i.queueOrigin === null || i.queueOrigin === "aside"));
		case "custom-record":
			return idle() && inputs.every(i => custom(i) && i.queueOrigin === null);
		case "abort-stranded":
			return (
				idle() &&
				inputs.every(i => s.abortStranded.includes(i.id) && ["steer", "followUp"].includes(i.queueOrigin ?? ""))
			);
		case "plan-peer":
			return (
				idle() &&
				inputs.every(
					i =>
						i.source === "irc-peer" &&
						i.originKind === "own" &&
						!i.provenance &&
						(i.queueOrigin === null || i.queueOrigin === "aside"),
				)
			);
		case "dispose-irc":
			return (
				!s.disposed &&
				!!event.call &&
				s.wake.calls?.some(c => c.call === event.call && c.kind === "dispose" && c.open) === true &&
				inputs.every(i => i.source === "irc-peer" && aside(i))
			);
		case "disposed-wake":
			return (
				s.disposed &&
				!s.disposal?.sealed &&
				idle() &&
				inputs.every(
					i =>
						i.source === "irc-peer" &&
						!i.provenance &&
						(i.queueOrigin === null || i.queueOrigin === "aside") &&
						!i.recorded &&
						!i.deliveries &&
						!i.vanished &&
						i.heldGeneration === null,
				)
			);
		default:
			return false;
	}
}

function userQueued(i: Observation): boolean {
	return (
		(i.content === "user" || (i.content === "custom" && i.attribution === "user" && i.display)) &&
		i.attribution !== "agent"
	);
}
function interruptSets(s: State): { drop: string[]; retain: string[] } {
	const drop: string[] = [],
		retain: string[] = [];
	for (const q of ["steer", "followUp"] as const) {
		let companion = false;
		for (const id of [...s.queues[q]].reverse()) {
			const i = item(s, id);
			if (frozenIds(s).has(id) || i.recorded || i.deliveries) continue;
			const recordable = i.content !== "developer" && i.display && !userQueued(i);
			if (recordable) {
				retain.unshift(id);
				companion = true;
			} else if (companion && i.hiddenCompanion) {
				retain.unshift(id);
			} else {
				drop.unshift(id);
				companion = false;
			}
		}
	}
	return { drop, retain };
}
// Guards choose legal operations. Independent predicates check their actual provider contexts.
export function transition(s: State, event: Event): Result {
	const result = guardedTransition(s, event);
	if (
		(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.HOLD_MODEL_AGREEMENT ===
		"1"
	)
		auditTransition(s, event, result);
	return result;
}
export function admissionBeforeSafetyRepairs(s: State, event: Event): boolean {
	return guardedTransition(s, event, true).ok;
}
function guardedTransition(s: State, event: Event, priorSafety = false): Result {
	try {
		let reason: string | undefined;
		const disposed = disposalReason(s, event);
		if (disposed) return { ok: false, state: s, violations: ["D1"], reason: disposed };
		const usage = usageReason(s, event);
		if (usage) return { ok: false, state: s, violations: ["J1"], reason: usage };
		const persistence = persistenceReason(s, event);
		if (persistence) return { ok: false, state: s, violations: ["PERSIST"], reason: persistence };
		const domain = redrawDomainReason(s, event);
		if (domain) return { ok: false, state: s, violations: ["HARNESS"], reason: domain };
		const retry = noStartRetryReason(s, event);
		if (retry) return { ok: false, state: s, violations: ["X2"], reason: retry };
		const auto = autoContinueReason(s, event);
		if (auto) return { ok: false, state: s, violations: ["N1"], reason: auto };
		if (
			event.type === "entry" &&
			event.kind === "auto-continue" &&
			(!["compaction", "interrupted-resume"].includes(event.trigger ?? "") ||
				event.driven !== false ||
				event.authority !== "none" ||
				(event.role ?? "input") !== "input" ||
				event.parent)
		)
			return {
				ok: false,
				state: s,
				violations: ["N1"],
				reason: "Automatic continuation needs its exact synthetic source and no authority",
			};
		const binding = bindingReason(s, event);
		if (binding) return { ok: false, state: s, violations: ["J1"], reason: binding };
		const moved = movedInputReason(s, event);
		if (moved) return { ok: false, state: s, violations: ["J1"], reason: moved };
		const chronology = chronologyReason(s, event);
		if (chronology) return { ok: false, state: s, violations: ["J1"], reason: chronology };
		const emitted = emittedReason(s, event);
		if (emitted) return { ok: false, state: s, violations: ["X2"], reason: emitted };
		const acceptedEmission = acceptedEmissionReason(s, event);
		if (acceptedEmission) return { ok: false, state: s, violations: ["X2"], reason: acceptedEmission };
		const append = appendReason(s, event);
		if (append) return { ok: false, state: s, violations: ["J1"], reason: append };
		const journal = journalReason(s, event);
		if (journal) return { ok: false, state: s, violations: ["J1"], reason: journal };
		const rewind = rewindReason(s, event);
		if (rewind) return { ok: false, state: s, violations: ["K2"], reason: rewind };
		const call = drivenCallReason(s, event);
		if (call) return { ok: false, state: s, violations: ["K2"], reason: call };
		const interrupt = interruptReason(s, event);
		if (interrupt) return { ok: false, state: s, violations: ["K2"], reason: interrupt };
		if (
			event.type === "ready" &&
			event.ids.some(id => {
				const i = s.items.find(i => i.id === id),
					f = i && open(i.fate);
				return !i || !f || f.tag === "history";
			})
		)
			return {
				ok: false,
				state: s,
				violations: ["A2"],
				reason: "Ready needs existing unrecorded input with live setup custody",
			};
		const callReason = callEvidenceReason(s, event);
		if (callReason) return { ok: false, state: s, violations: ["R5"], reason: callReason };
		const classifier = classifierReason(s, event);
		if (classifier) return { ok: false, state: s, violations: ["R5"], reason: classifier };
		if (event.type.startsWith("hidden-")) reason = hiddenReason(s, event as HiddenEvent);
		if (hiddenClaimNeedsTake(s, event))
			reason = "Explicit setup must take all eligible hidden input before its claim";
		if (event.type === "session-file" || event.type === "session-connection") reason = sessionReason(s, event);
		if (event.type === "input-settled") reason = inputSettlementReason(s, event);
		if (pendingEmissionReason(s, event)) reason = pendingEmissionReason(s, event);
		const abortReason = abortPhaseReason(s, event);
		if (abortReason) return { ok: false, state: s, violations: ["A5"], reason: abortReason };
		if (
			event.type === "entry" &&
			event.form &&
			event.submission &&
			JSON.stringify(event.form) !== JSON.stringify(event.submission.normalForm)
		)
			reason = "Prepared entry differs from its immutable ordinary form";
		if (event.type === "entry" && !event.parent && !entrySetupGuard(s, event))
			return { ok: false, state: s, violations: ["A8"], reason: "Entry needs its observed setup guard route" };
		if (cancelledSetupEvent(s, event))
			return {
				ok: false,
				state: s,
				violations: ["A7"],
				reason: "Cancelled setup only reports its public turn-setup drop",
			};
		{
			const invalid = terminalReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (event.type === "derived" && typeof event.display !== "boolean")
			return { ok: false, state: s, violations: [], reason: "Derived event needs its observed display boolean" };
		if (event.type === "retry-recovered") {
			const invalid = retryRecoveredReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (event.type === "retry-scheduled") {
			const invalid = retryScheduledReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (event.type === "model-call-start") {
			const invalid = recordContextReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (isRunDerived(event)) {
			const invalid = runDerivedReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		{
			const invalid = runDerivedUseReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (
			event.type === "derived" &&
			typeof event.owner === "string" &&
			["step-notice", "delivery-guide"].includes(event.kind)
		)
			return { ok: false, state: s, violations: [], reason: "Boundary producer requires run ownership" };
		if (event.type === "tool-record" || event.type === "chain-prune" || event.type === "compact-history") {
			const invalid =
				event.type === "tool-record"
					? toolRecordReason(s, event)
					: event.type === "chain-prune"
						? chainPruneReason(s)
						: summarizedRecordReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (event.type === "transcript-reset") {
			const invalid = conversationResetReason(s, event);
			if (invalid) reason = invalid;
		}
		if (event.type === "reply-record") {
			const invalid = replyReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (
			event.type === "claim" &&
			s.wake.transitioning &&
			event.ids.some(
				id =>
					item(s, id).source === "irc-peer" &&
					["aside", "idleWake", "deferredWake"].includes(item(s, id).queueOrigin ?? ""),
			)
		)
			reason = "IRC wake waits for the session transition";
		if (event.type === "model-call-start") {
			const invalid = sideStartReason(s, event);
			if (invalid) reason = invalid;
		}
		if (event.type === "side-call") {
			const invalid = sideCreationReason(s, event);
			if (invalid) reason = invalid;
		}
		if (event.type === "request-written") reason = writtenReason(s, event);
		if (event.type === "record-saved") reason = recordSavedReason(s, event);
		if (event.type === "tool-context") {
			const invalid = toolContextReason(s, event);
			if (invalid) return { ok: false, state: s, violations: [], reason: invalid };
		}
		if (event.type === "input-result" || event.type === "setup-start-admitted") reason = inputReason(s, event);
		if (event.type === "ttsr-source") reason = ttsrSourceReason(s, event);
		if (event.type === "history-rewrite") reason = rewriteReason(s, event);
		const inputContext = inputContextReason(s, event);
		if (inputContext) reason = inputContext;
		const acceptanceReason = acceptanceRestorationReason(s, event);
		if (acceptanceReason) reason = acceptanceReason;
		const chainReason = chainRepairReason(s, event);
		if (chainReason) reason = chainReason;
		const routeReason = inputRouteReason(s, event);
		if (routeReason) reason = routeReason;
		if (event.type === "enqueue" && event.requireClient && (!s.run?.client || !s.run.streaming))
			reason = "Active steering requires the client prompt actual run claim";
		if (event.type === "request-end" && event.contextOverflow) {
			const r = s.requests.find(r => r.id === event.request),
				op = s.sides.find(op => op.id === r?.sideId);
			if (
				!r ||
				r.status !== "started" ||
				event.outcome !== "failed" ||
				!op?.compaction ||
				r.stream === "turn-prefix" ||
				!["text-windows", "split-turn"].includes(op.compaction.strategy)
			)
				reason = "Overflow retry needs a failed current compaction window";
		}
		if (
			event.type === "side-call" &&
			event.phase === "finish" &&
			(!s.sides.some(
				op =>
					op.id === event.id &&
					(op.multiRound || op.compaction) &&
					op.roundPhase === "between" &&
					(op.status === "sent" ||
						(op.kind === "compaction" &&
							op.compaction?.strategy === "local" &&
							!s.requests.some(r => r.sideId === op.id))) &&
					compactionComplete(s, op),
			) ||
				s.requests.some(r => r.sideId === event.id && r.status === "started"))
		)
			reason = "Side completion needs its accepted final round";
		{
			const invalid = transportReason(s, event);
			if (invalid) reason = invalid;
		}
		if (["ttsr-match", "ttsr-reserve", "ttsr-release"].includes(event.type))
			reason = ttsrReason(s, event as TtsrEvent);
		if (["wake-gate", "wake-schedule", "wake-cancel", "wake-close", "wake-release-deferred"].includes(event.type))
			reason = wakeReason(s, event as WakeEvent);
		if (["boundary-offer", "boundary-drain", "boundary-build", "boundary-finish"].includes(event.type))
			reason = boundaryReason(s, event as BoundaryEvent);
		if (
			[
				"yield-register",
				"yield-unregister",
				"irc-take-held",
				"irc-restore-held",
				"irc-clear",
				"irc-restore",
				"yield-take",
				"yield-settle",
				"drain-discard-built",
			].includes(event.type)
		)
			reason = specialReason(s, event as SpecialEvent);
		if (event.type === "queue-operation") {
			try {
				selectQueueCall(s, event.call);
			} catch (e) {
				reason = (e as Error).message;
			}
		}
		if (event.type === "prepare-claim") {
			if (
				s.disposed ||
				(s.run && (!s.run.streaming || s.run.refused || s.run.pending)) ||
				s.preparations.some(p => p.id === event.id || p.status === "claimed") ||
				!deliverableBatch(s, event.queue, event.mode, event.grouping).length
			)
				reason = "Preparation claim needs fresh identity and an available deliverable prefix";
			const owner = event.continuation ?? event.id;
			if (!s.run && s.continuations.some(c => c.id === owner && c.status !== "preparing"))
				reason = "Idle preparation owner already ended or was adopted";
		}
		if (event.type === "live-accept") {
			const r = s.requests.find(r => r.id === event.request);
			if (
				!r ||
				r.target !== "live" ||
				r.status !== "started" ||
				!s.run ||
				s.run.id !== r.runId ||
				s.run.refused ||
				JSON.stringify(r.context) !== JSON.stringify(event.context)
			)
				reason = "Live acceptance needs its current exact provider frame";
		}
		if (event.type === "prepare-release" && !s.preparations.some(p => p.id === event.claim && p.status === "claimed"))
			reason = "Preparation release needs its active exact claim";
		if (
			event.type === "continuation-end" &&
			!s.continuations.some(c => c.id === event.id && (c.status === "preparing" || c.status === "cancelled"))
		)
			reason = "Continuation ending needs its preparing controller";
		if (
			event.type === "claim" &&
			event.outcome !== "busy" &&
			event.ids.some(id =>
				["idleWake", "deferredWake"].includes(
					item(s, id).custody?.type === "queue"
						? (item(s, id).custody as Extract<Custody, { type: "queue" }>).queue
						: "",
				),
			)
		)
			reason = "Wake claim waits for scheduler release";
		if (
			event.type === "claim" &&
			s.wake.drainPaused &&
			event.ids.some(
				id =>
					s.yieldDeliveries.some(d => d.mode === "idle" && d.ids.includes(id)) ||
					(item(s, id).custody?.type === "queue" &&
						["yield", "aside"].includes((item(s, id).custody as Extract<Custody, { type: "queue" }>).queue)),
			)
		)
			reason = "Wake claim waits for scheduler release";
		if (event.type === "claim" && event.continuation) {
			const c = s.continuations.find(c => c.id === event.continuation);
			const ids = s.items
				.map(inspect)
				.filter(i => i.custody?.type === "delivery" && i.custody.owner === event.continuation)
				.map(i => i.id);
			if (
				!c ||
				c.status !== "preparing" ||
				s.run ||
				!ids.length ||
				event.ids.length !== ids.length ||
				event.ids.some(id => !ids.includes(id)) ||
				s.preparations.some(p => p.owner === event.continuation && p.status === "claimed")
			)
				reason = "Run adoption needs its exact committed idle continuation batch";
		}
		if (event.type === "prepare-deferred-live") {
			const expected = s.items
				.map(inspect)
				.filter(i => i.custody?.type === "live" && i.custody.runId === s.run?.id && !i.deliveries)
				.sort((a, b) => (a.queueStamp ?? Infinity) - (b.queueStamp ?? Infinity))
				.map(i => i.id);
			if (
				!s.run?.exists ||
				!s.run.streaming ||
				s.run.refused ||
				s.run.pending ||
				!expected.length ||
				JSON.stringify(event.ids) !== JSON.stringify(expected) ||
				(event.carried &&
					JSON.stringify(event.carried) !==
						JSON.stringify(carriedSurvivors(s, heldAdditions(s, event.ids), event.yieldOutcomes)))
			)
				reason = "Deferred live boundary needs its exact declined batch and required held carry";
		}
		if (
			event.type === "prepare-live" &&
			(!s.run?.exists ||
				!s.run.streaming ||
				s.run.refused ||
				s.run.pending ||
				s.items
					.map(inspect)
					.some(i => i.custody?.type === "live" && i.custody.runId === s.run!.id && !i.deliveries) ||
				!event.ids.length ||
				JSON.stringify(event.ids) !== JSON.stringify(deliverableBatch(s, "steer", event.mode, event.grouping)))
		)
			reason = "Live take needs exact deliverable steering and its previous frame settled without decline";
		if (
			event.type === "live-decline" &&
			(!s.run ||
				(event.request
					? !s.requests.some(
							r =>
								r.id === event.request &&
								r.target === "live" &&
								r.status === "started" &&
								s.run?.pending === r.id,
						)
					: !s.items
							.map(inspect)
							.some(i => i.custody?.type === "live" && i.custody.runId === s.run?.id && !i.deliveries)))
		)
			reason = "Decline needs its current untaken frame";
		if (
			event.type === "drain-begin" &&
			(!s.run?.exists ||
				!s.run.streaming ||
				s.run.refused ||
				s.run.pending ||
				s.drains.some(d => d.id === event.id) ||
				!(event.queue === "irc" ? s.queues.interrupt.length + s.queues.aside.length : s.queues[event.queue].length))
		)
			reason = "Drain needs current boundary and a fresh identity";
		if (event.type === "drain-build") {
			const d = s.drains.find(d => d.id === event.drain);
			if (
				!d ||
				d.complete ||
				!s.run?.exists ||
				!s.run.streaming ||
				s.run.refused ||
				s.run.pending ||
				!Number.isInteger(event.count) ||
				event.count < 1 ||
				event.count > drainUnits(s, d).length
			)
				reason = "Build needs an available captured drain prefix";
		}
		if (event.type === "drain-complete") {
			const d = s.drains.find(d => d.id === event.drain);
			if (!d || d.complete) reason = "Drain completion is exactly once";
			else {
				const expected = d.members.filter(id => {
					const c = item(s, id).custody;
					return c?.type === "drain" && c.operation === d.id;
				});
				if (event.actual && JSON.stringify(event.actual) !== JSON.stringify(expected))
					reason = "Drain returns exactly its ordered unbuilt remainder";
			}
		}
		if (event.type === "resolve-interrupt") {
			const expected = [
				...s.items
					.map(inspect)
					.filter(i => i.custody?.type === "extracted" && i.custody.operation === "extract-interrupt")
					.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
					.map(i => i.id),
				...s.queues.nextTurn.filter(id => rawItem(s, id).provenance?.kind === "advisor-card"),
			];
			if (!expected.length || JSON.stringify(event.outcomes.map(x => x.id)) !== JSON.stringify(expected))
				reason = "Interrupt resolution needs exact extracted order";
			for (const x of event.outcomes) {
				const want =
					rawItem(s, x.id).provenance?.kind === "advisor-card"
						? "preserve"
						: s.run?.streaming
							? "followUp"
							: s.holding && !stamped(item(s, x.id))
								? "held"
								: "record";
				if (x.outcome !== want) reason = "Interrupt resolution is per-item authority, never a sibling aggregate";
			}
		}
		if (event.type === "abort-stranded") {
			const expected = s.abortStranded.filter(id => {
				const i = item(s, id);
				return !i.vanished && !i.recorded && !i.deliveries;
			});
			if (event.ids.length !== expected.length || expected.some(id => !event.ids.includes(id)))
				reason = "Abort-stranded outcome must resolve its exact extracted input";
			if (
				new Set(
					event.ids.map(id =>
						s.run?.streaming ? "followUp" : s.holding && !stamped(item(s, id)) ? "held" : "record",
					),
				).size > 1
			)
				reason = "Mixed interrupt input requires per-item resolution";
			const required = s.run?.streaming
				? "followUp"
				: s.holding && event.ids.some(id => !stamped(item(s, id)))
					? "held"
					: "record";
			if (event.outcome !== required) reason = "Abort-stranded outcome disagrees with streaming and hold state";
		}
		if (event.type === "compact-history") {
			const op = operation(s, event.sideId),
				visible = s.providerHistory;
			const held = s.transcript.filter(id => {
				const i = item(s, id);
				return !i.carriedCount && (i.heldGeneration !== null || s.pendingWithhold.includes(id));
			});
			if (
				JSON.stringify([...event.summarized, ...event.kept]) !== JSON.stringify(visible) ||
				op.kind !== "compaction" ||
				op.status !== "sent" ||
				s.items.some(i => i.id === event.summary) ||
				new Set([...event.summarized, ...event.kept]).size !== event.summarized.length + event.kept.length ||
				visible.some(id => ![...event.summarized, ...event.kept].includes(id)) ||
				[...event.summarized, ...event.kept].some(id => !visible.includes(id)) ||
				held.some(id => event.summarized.includes(id) || !event.kept.includes(id))
			)
				reason = "Compaction must preserve every withheld record outside its plain summary";
		}
		if (event.type === "fold" && event.disposition === "withdraw")
			reason = "Use a public queue-operation with its actual call arguments";
		if (event.type === "payload-sent") {
			const r = request(s, event.request);
			if (
				(!callerRequest(s, r) && r.transcriptGeneration !== s.transcriptGeneration) ||
				r.settled ||
				r.status !== "started"
			)
				reason = "Payload evidence needs its current unaccepted request";
			if (JSON.stringify(event.context) !== JSON.stringify(r.context))
				reason = "Actual provider context differs from assembled request";
		}
		if (event.type === "abort-queues") {
			const expected = [
				...new Set([
					...s.items
						.map(inspect)
						.filter(
							i =>
								i.queueOrigin &&
								!frozenIds(s).has(i.id) &&
								!i.recorded &&
								!i.deliveries &&
								i.source === "session-stop-continuation",
						)
						.map(i => i.id),
					...(event.cause === "user-interrupt" ? interruptSets(s).drop : []),
				]),
			];
			if (event.ids.length !== expected.length || expected.some(id => !event.ids.includes(id)))
				reason = "Abort queue outcome must name exactly its source-bound cleared items";
		}
		if (event.type === "fold" && event.disposition === "record" && !recordRouteFits(s, event))
			reason = "No-turn record needs its observed route and matching source inputs";
		if (event.type === "refusal" && "touched" in event)
			reason = "Refusal item scope is derived from its target, not a caller list";
		if (event.type === "request-end" && event.stopCause === "hold")
			return {
				ok: false,
				state: s,
				violations: [],
				reason: "Hold stop is an early current-run ending, never a request outcome",
			};
		if (event.type === "request-stop" || event.type === "request-end") {
			const r = request(s, event.request);
			if (
				r.target === "side" &&
				r.sideId &&
				operation(s, r.sideId).status === "refused" &&
				(event.type !== "request-end" || event.outcome !== "refused")
			)
				return { ok: false, state: s, violations: [], reason: "Refused side request only ends refused" };
		}
		if (event.type === "request-stop" || event.type === "request-end") {
			const r = request(s, event.request),
				outcome = event.type === "request-end" ? event.outcome : "stopped";
			if (r.status === outcome) return { ok: true, state: s, violations: [] };
			if (r.status !== "started") reason = "Request settlement conflicts with terminal outcome";
			else if (
				(!callerRequest(s, r) && r.transcriptGeneration !== s.transcriptGeneration) ||
				(r.target === "side"
					? !r.sideId ||
						(!["pending", "sent"].includes(operation(s, r.sideId).status) &&
							!(operation(s, r.sideId).status === "refused" && outcome === "refused"))
					: !s.run || s.run.id !== r.runId || s.run.pending !== r.id)
			)
				reason = "Request settlement needs its current run or side operation";
		}
		if (
			(event.type === "request-end" || event.type === "turn-end-before-permission") &&
			event.stopCause === "hold" &&
			(event.outcome !== "gated" || !s.holding || !s.run || hasRunAuthority(s))
		)
			reason = "Hold stop requires the current run to have no explicit or own authority";
		if (s.run && !s.run.streaming) {
			const owned = runItemIds(s);
			if (
				(event.type === "derived" && typeof event.owner === "string" && owned.includes(event.owner)) ||
				(event.type === "side-call" && !!event.owner && owned.includes(event.owner)) ||
				(event.type === "model-call-start" &&
					event.target === "side" &&
					!!event.sideId &&
					!!operation(s, event.sideId).owner &&
					owned.includes(operation(s, event.sideId).owner!)) ||
				(event.type === "refusal" &&
					event.accepted !== false &&
					(event.target === "run" || event.target === "claim")) ||
				(event.type === "abort" && (event.target ?? "all") !== "sides")
			)
				reason = "Early-ended run has no further work before its run-end";
		}
		if (event.type === "run-end" && event.outcome && (event.outcome === "refused") !== !!s.run?.refused)
			reason = "Run outcome disagrees with its recorded refusal";
		if (event.type === "run-end" && !s.run) reason = "Run end needs a current claim";
		if (event.type === "abort") {
			const scope = runItemIds(s, true),
				sides = s.sides.filter(
					op =>
						(op.roundPhase !== "finished" ||
							(op.kind === "branch-summary" && !!op.summaryAbort && !op.summaryClosed)) &&
						(!event.sideIds || event.sideIds.includes(op.id)),
				);
			if (event.target === "sides" && !sides.length)
				reason = "Abort needs its current run or pending side operation";
			if ((event.drop ?? []).some(id => !scope.includes(id) || !rawItem(s, id).provenance))
				reason = "Abort cannot drop another run's input";
		}
		if (event.type === "refusal" && event.accepted !== false) {
			if (s.boundaryDrains.some(d => !d.complete && d.cursor > 0))
				reason = "Session refusal cannot interleave synchronous boundary resolution";
			if (event.source === "cost-cap" && s.run?.pending)
				reason = "Cost-cap hook refuses before any permitted model request";
			if (event.preparation) {
				const p = s.preparations.find(p => p.id === event.preparation);
				if (
					event.target !== "claim" ||
					!p ||
					p.status !== "claimed" ||
					p.runId !== (s.run?.id ?? null) ||
					(p.runId === null && s.continuations.find(c => c.id === p.owner)?.status !== "preparing")
				)
					reason = "Preparation refusal needs its exact active controller-owned claim";
			}
			if (
				(event.target === "run" || event.target === "claim") &&
				!s.run &&
				!(
					event.target === "claim" &&
					event.preparation &&
					s.preparations.some(p => p.id === event.preparation && p.status === "claimed" && p.runId === null)
				)
			)
				reason = "Run refusal needs its current claim or a named active idle preparation";
			if (event.target === "side" && (!event.sideId || operation(s, event.sideId).roundPhase === "finished"))
				reason = "Side refusal needs its pending operation";
			if (
				event.request &&
				((request(s, event.request).status !== "started" &&
					!(
						event.source === "live-run" &&
						event.target === "run" &&
						request(s, event.request).status === "accepted"
					)) ||
					(event.target === "side"
						? request(s, event.request).sideId !== event.sideId
						: request(s, event.request).runId !== s.run?.id))
			)
				reason = "Refusal request identity does not belong to its target";
		}
		if (event.type === "turn-end-before-permission" && event.stopCause === "withdrawn") {
			const invalid = withdrawalStopReason(s, event);
			if (invalid) reason = invalid;
		}
		if (event.type === "turn-end-before-permission" && event.stopCause !== "withdrawn") {
			const expected = earlyInputIds(s);
			if (
				!s.run ||
				!s.run.streaming ||
				s.run.pending ||
				expected.length !== event.ids.length ||
				expected.some(id => !event.ids.includes(id))
			)
				reason = "Early ending must settle exactly its current claim or prepared input";
			if (!ownerTogether(s, event.ids, s.run?.controls))
				reason = "Early ending cannot split derived input from its owner";
			if (
				event.recorded.some(
					id =>
						item(s, id).derivedFrom &&
						!ownerSupportsRecord(s, rawItem(s, id), {
							type: "early-end",
							outcome: event.outcome,
							recorded: event.recorded,
						}),
				)
			)
				reason = "Early derived record needs its owner recorded with this ending";
			if (
				event.recorded.some(id => !event.ids.includes(id) || item(s, id).heldGeneration !== null) &&
				!s.run?.refused
			)
				reason = "Early ending cannot record held or unrelated input";
			if (
				!s.run?.refused &&
				event.ids.some(id => {
					const i = item(s, id);
					return (
						i.role !== "input" ||
						i.vanished ||
						i.transcriptGeneration !== s.transcriptGeneration ||
						frozenIds(s).has(id) ||
						(i.deliveries > 0 && !(i.custody?.type === "live" && !i.recorded)) ||
						(s.transcript.includes(id) &&
							(!s.run?.roots.includes(id) || open(rawItem(s, id).fate)?.lease !== "live"))
					);
				})
			)
				reason = "Early ending needs current untaken input, not controls, old history or reserved input";
		}
		if (
			event.type === "run-end" &&
			s.run?.streaming &&
			!s.run.refused &&
			!s.conversation.records.some(o => o.role === "assistant" && o.outcome === "error" && o.runId === s.run!.id) &&
			s.run.roots.some(id => {
				const i = item(s, id);
				return (
					!i.deliveries &&
					!i.vanished &&
					!s.transcript.includes(id) &&
					!s.requests.some(r => r.runId === s.run!.id && r.ids.includes(id) && r.status !== "started")
				);
			})
		)
			reason = "Unsettled input claim must end through a real early outcome, abort or refusal";
		if (event.type === "entry" && event.parent) {
			const i = item(s, event.parent),
				f = open(rawItem(s, event.parent).fate);
			if (
				!f ||
				f.tag === "history" ||
				!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) ||
				f.custody.type !== "entered" ||
				rawItem(s, event.parent).fate.tag === "reserved" ||
				i.deliveries ||
				i.recorded
			)
				reason = "Preprocessing parent setup already published";
		}
		if (
			event.type === "entry" &&
			event.parent &&
			(item(s, event.parent).vanished || item(s, event.parent).transcriptGeneration !== s.transcriptGeneration)
		)
			reason = "Preprocessing parent belongs to a discarded transcript";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(
				id =>
					item(s, id).place === "gone" ||
					item(s, id).role !== "input" ||
					frozenIds(s).has(id) ||
					item(s, id).deliveries > 0 ||
					s.transcript.includes(id),
			)
		)
			reason = "Standalone record needs existing unreserved, unrecorded input";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			!!s.run &&
			event.ids.some(id => [...s.run!.roots, ...s.run!.controls].includes(id))
		)
			reason = "Claimed input records only through its request or real claim ending";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(
				id =>
					item(s, id).derivedFrom && !ownerSupportsRecord(s, rawItem(s, id), { type: "record", ids: event.ids }),
			)
		)
			reason = "Standalone derived record has no recorded or same-event owner";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(owner =>
				s.requests.some(r => r.status === "started" && r.ids.some(id => item(s, id).derivedFrom === owner)),
			)
		)
			reason = "Owner cannot separately record while its derived input is reserved";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(id => {
				const owner = item(s, id).derivedFrom;
				return (
					!!owner && item(s, owner).role === "input" && !event.ids.includes(owner) && !s.transcript.includes(owner)
				);
			})
		)
			reason = "No-turn derived record needs a same-record or existing recorded owner";
		if (event.type === "abort" && (event.drop ?? []).some(id => s.transcript.includes(id)))
			reason = "Abort cannot drop recorded history; use explicit withhold or reset";
		if (
			event.type === "fold" &&
			event.disposition === "withdraw" &&
			event.ids.some(id => {
				const i = item(s, id);
				return (
					i.role !== "input" ||
					i.queueOrigin === null ||
					i.deliveries > 0 ||
					s.transcript.includes(id) ||
					i.vanished ||
					!queues.some(q => s.queues[q].includes(id))
				);
			})
		)
			reason = "Only unrecorded queued originals may be withdrawn; controls/direct/accepted input cannot";
		if (withholdReason(s, event)) reason = withholdReason(s, event);
		if (event.type === "claim" && event.outcome !== "busy") {
			const inputs = event.ids.map(id => item(s, id)),
				controls = (event.controls ?? []).map(id => item(s, id));
			if (
				s.disposed ||
				s.run ||
				inputs.some(
					i =>
						i.role !== "input" ||
						i.deliveries ||
						i.place === "gone" ||
						s.transcript.includes(i.id) ||
						frozenIds(s).has(i.id),
				) ||
				controls.some(i => i.role !== "control" || i.activated || !stamped(i) || frozenIds(s).has(i.id))
			)
				reason = "Ineligible claim";
			else if (s.holding && ![...inputs, ...controls].some(i => stamped(i)))
				reason = "Claim needs stamped authority";
		}
		if (
			event.type === "claim" &&
			event.outcome !== "busy" &&
			event.ids.some(id => item(s, id).kind === "held") &&
			![...event.ids, ...(event.controls ?? [])].some(
				id => stamped(item(s, id)) && item(s, id).authority === "explicit",
			)
		)
			reason = "Held roots need an explicit carrier even after standing hold release";
		if (
			event.type === "claim" &&
			event.ids.some(
				id => item(s, id).kind !== "held" && ["yield", "aside"].includes(item(s, id).queueOrigin ?? ""),
			) &&
			event.ids.some(id => ["steer", "followUp"].includes(item(s, id).queueOrigin ?? ""))
		)
			reason = "Idle yield wake cannot claim steering or follow-up originals";
		if (
			event.type === "claim" &&
			event.ids.some(id => {
				const owner = item(s, id).derivedFrom;
				return owner !== null && !event.ids.includes(owner) && !(event.controls ?? []).includes(owner);
			})
		)
			reason = "Derived claim must include its owning input or control";
		if (
			event.type === "claim" &&
			event.outcome === "busy" &&
			(!s.run ||
				!s.run.streaming ||
				!!event.controls?.length ||
				!event.ids.length ||
				new Set(event.ids).size !== event.ids.length ||
				event.ids.some(id => {
					const i = item(s, id);
					return (
						i.role !== "input" ||
						i.kind === "held" ||
						i.deliveries > 0 ||
						i.recorded ||
						frozenIds(s).has(id) ||
						!i.ready ||
						i.transcriptGeneration !== s.transcriptGeneration ||
						!(["yield", "aside"].includes(i.queueOrigin ?? "") && queues.some(q => s.queues[q].includes(id)))
					);
				}))
		)
			reason = "Busy wake restore needs current unheld yield/aside originals and no ownership";
		if (event.type === "side-call" && event.phase === "session-changed") {
			const op = s.sides.find(op => op.id === event.id);
			if (
				!op ||
				op.kind !== "ephemeral-turn" ||
				op.roundPhase === "finished" ||
				(!op.possiblySessionInvalidated && !op.sessionInvalidated) ||
				s.requests.some(r => r.sideId === op.id && r.status === "started")
			)
				reason = "Side session change needs its pending readiness check";
		}
		if (event.type === "derived" && typeof event.owner === "string") {
			const owner = item(s, event.owner),
				producer = event.producer ? operation(s, event.producer) : null;
			if (
				owner.vanished ||
				(!producer &&
					owner.originKind === "automatic" &&
					["memory-recall", "mode", "keyword", "attachment", "prelude"].includes(event.kind) &&
					!preparationCompanionOwner(s, owner.id, event.kind)) ||
				(!producer &&
					(owner.transcriptGeneration !== s.transcriptGeneration ||
						(owner.derivedInvalidated === null &&
							(!(
								stamped(owner) ||
								s.run?.authority.some(a => a.id === owner.id && a.valid) ||
								preparationCompanionOwner(s, owner.id, event.kind)
							) ||
								(!owner.setupOpen &&
									!preparationCompanionOwner(s, owner.id, event.kind) &&
									!(
										s.run &&
										!s.run.refused &&
										(s.run.roots.includes(owner.id) ||
											s.run.prepared.includes(owner.id) ||
											s.run.authority.some(a => a.id === owner.id && a.valid))
									))))))
			)
				reason = "Derived content outlived its owner";
			if (producer && producer.owner !== event.owner) reason = "Product owner differs from producing operation";
			if (producer?.kind === "ttsr-judge" && event.kind !== "ttsr-injection")
				reason = "TTSR producer emits only its delivered injection";
			if (producer?.status === "cancelled") reason = "Producing operation ended";
		}
		if (
			event.type === "derived" &&
			event.producer &&
			(operation(s, event.producer).status !== "sent" || operation(s, event.producer).roundPhase !== "finished")
		)
			reason = "Side product requires its producer's accepted output";
		if (event.type === "enqueue") {
			const i = item(s, event.id);
			const queuedKind =
				!!i.provenance &&
				(["checkpoint", "wrap-up", "advisor-card"].includes(i.provenance.kind) ||
					(i.provenance.kind === "ttsr-injection" && event.queue === "aside")) &&
				i.provenance.expiry === "hold" &&
				(["steer", "followUp", "nextTurn"].includes(event.queue) ||
					(i.provenance.kind === "ttsr-injection" && event.queue === "aside")) &&
				!!s.run?.exists &&
				!s.run.refused &&
				derivedAuthority(s, i) &&
				(s.run.roots.includes(i.provenance.owner) ||
					s.run.authority.some(a => a.id === i.provenance!.owner && a.valid));
			if (
				i.role !== "input" ||
				i.place !== "entered" ||
				(i.provenance && !queuedKind) ||
				i.recorded ||
				(!!s.run && [...s.run.roots, ...s.run.controls, ...s.run.prepared].includes(i.id)) ||
				s.requests.some(r => r.ids.includes(i.id) || r.controls.includes(i.id))
			)
				reason =
					"Enqueue needs fresh original or approved hold-kind under its live owner; never claimed, requested or recorded input";
		}
		if (event.type === "side-call" && !event.phase && event.kind !== "dispose-closing") {
			if (
				(s.disposed &&
					!(
						event.kind === "compaction" &&
						event.startedDisposed === false &&
						!event.owner &&
						!event.compaction
					)) ||
				(s.holding &&
					!event.owner &&
					!(s.disposed && event.kind === "compaction" && event.startedDisposed === false)) ||
				(event.owner &&
					(!stamped(item(s, event.owner)) ||
						!(
							item(s, event.owner).setupOpen ||
							(!!s.run &&
								!s.run.refused &&
								(s.run.roots.includes(event.owner) || s.run.authority.some(e => e.id === event.owner)))
						)))
			)
				reason = "Side preparation is held or its owning entry ended";
			if (event.owner && item(s, event.owner).role === "side" && s.sides.some(op => op.owner === event.owner))
				reason = "Side stamp already spent";
			if (event.owner && item(s, event.owner).derivedInvalidated !== null)
				reason = "Owning entry lost side authority";
			if (event.kind === "cache-warm" && s.holding) reason = "Cache warming is automatic";
		}
		if (event.type === "model-call-start") {
			if (event.target !== "side" && s.run && !s.run.streaming)
				reason = "An early-ended run cannot start another model request";
			const ids = event.ids.map(id => item(s, id));
			if (
				event.ids.some(id => {
					const f = open(rawItem(s, id).fate);
					return (
						f?.tag !== "history" &&
						(f?.unaccepted === "discard" ||
							(f?.custody.type === "extracted" && f.custody.operation === "detached"))
					);
				})
			)
				reason = "Withdrawn unwritten input cannot enter a later request";
			if (
				event.ids.some(id =>
					["idleWake", "deferredWake"].includes(
						item(s, id).custody?.type === "queue"
							? (item(s, id).custody as Extract<Custody, { type: "queue" }>).queue
							: "",
					),
				)
			)
				reason = "Parked wake cannot enter a provider call before its scheduler releases it";
			if (s.pendingWithhold.length) reason = "Recorded refused batch must be withheld before any model call";
			if (event.ids.some(id => item(s, id).custody?.type === "claim"))
				reason = "Uncommitted preparation claim cannot enter a model request";
			if (
				!callerEvent(s, event) &&
				[...event.ids, ...event.context].some(id => item(s, id).place === "gone" || item(s, id).dropped)
			)
				reason = "Gone input cannot enter a provider context";
			if (
				(s.disposed && !callerEvent(s, event)) ||
				new Set(event.ids).size !== event.ids.length ||
				ids.some(
					i =>
						i.role !== "input" ||
						(i.deliveries &&
							!(!i.recorded && i.custody?.type === "live") &&
							!s.requests.some(
								r =>
									r.runId === s.run?.id &&
									r.target === "live" &&
									r.status === "accepted" &&
									r.ids.includes(i.id),
							)) ||
						i.place === "gone" ||
						!i.ready ||
						frozenIds(s).has(i.id),
				)
			)
				reason = "Request has unavailable input";
			if (
				event.ids.some(
					id =>
						s.transcript.includes(id) &&
						item(s, id).kind !== "held" &&
						(!s.run?.roots.includes(id) || open(rawItem(s, id).fate)?.lease !== "live") &&
						!s.requests.some(
							r => r.runId === s.run?.id && r.target === "live" && r.status === "accepted" && r.ids.includes(id),
						),
				)
			)
				reason = "Only the current direct run-start record may be submitted as new history input";
			if (
				!callerEvent(s, event) &&
				event.context.some(
					id =>
						(item(s, id).role !== "input" && !publishedSideHistory(s, id)) ||
						(!s.transcript.includes(id) &&
							!event.ids.includes(id) &&
							!(event.target === "run" && retryContext(s, id)) &&
							!(event.target !== "side" && activeProviderModes(s).includes(id)) &&
							!(
								event.target !== "side" &&
								open(rawItem(s, id).fate)?.tag === "history" &&
								(open(rawItem(s, id).fate) as HistoryFate).snapshotRun === s.run?.id
							)),
				)
			)
				reason = "Provider context needs current history or this request's submitted input";
			if (
				event.ids.some(id => {
					const ownerId = item(s, id).derivedFrom;
					if (!ownerId) return false;
					if (event.ids.includes(ownerId)) return false;
					const run = s.run;
					return (
						!run ||
						run.refused ||
						!(
							(run.controls.includes(ownerId) && !item(s, ownerId).activated) ||
							run.authority.some(a => a.id === ownerId && a.valid)
						)
					);
				})
			)
				reason = "Derived input must ride its owner or its current run authority";
			if (event.target !== "side" && s.run?.controls.some(id => frozenIds(s).has(id)))
				reason = "Request control is reserved by an unresolved request";
			if (
				!callerEvent(s, event) &&
				[...event.ids, ...event.context].some(id => {
					const i = item(s, id);
					return i.transcriptGeneration !== s.transcriptGeneration || (i.resetQueued && !event.ids.includes(id));
				})
			)
				reason = "Discarded transcript input cannot enter a new context";
			if (
				event.target === "live" &&
				(ids.some(i => i.kind === "held" || i.content !== "user") ||
					!s.requests.some(r => r.runId === s.run?.id && r.target === "run" && r.status === "accepted"))
			)
				reason = "Live frame requires an accepted response and carries no held/custom input";
			if (ids.some(i => i.derivedFrom && !derivedAvailable(s, i))) reason = "Derived input outlived its owner";
			if (event.target === "side") {
				const op = operation(s, event.sideId!);
				if (op.sessionInvalidated) reason = "Side turn lost its captured session";
				if (
					ids.length ||
					!(
						op.status === "pending" ||
						(op.multiRound && op.roundPhase === "between") ||
						(op.compaction && op.status === "sent")
					) ||
					(op.owner &&
						!(
							(op.ownerScope !== "run" &&
								item(s, op.owner).setupOpen &&
								![...(s.run?.roots ?? []), ...(s.run?.controls ?? [])].includes(op.owner)) ||
							(op.ownerScope !== "setup" &&
								!!s.run &&
								!s.run.refused &&
								(s.run.roots.includes(op.owner) || s.run.authority.some(e => e.id === op.owner)))
						)) ||
					(s.holding && !op.retrospective && (!op.owner || !stamped(item(s, op.owner))))
				)
					reason = "Side operation has no authority";
				if (op.kind === "cache-warm" && s.holding) reason = "Cache warming is automatic";
				if (op.owner && item(s, op.owner).derivedInvalidated !== null) reason = "Owning entry lost side authority";
			} else {
				const r = s.run;
				if (
					!r ||
					r.refused ||
					r.pending ||
					(!r.exists && r.roots.length > 0 && !event.ids.some(id => r.roots.includes(id)) && !r.controls.length)
				)
					reason = "Run has no current claim";
				if (
					s.holding &&
					!ids.some(i => stamped(i) || derivedAuthority(s, i)) &&
					!r?.authority.some(g => g.valid) &&
					!r?.controls.some(id => {
						const i = item(s, id);
						return stamped(i) && !i.activated && !frozenIds(s).has(id);
					})
				)
					reason = "Run has no authority";
				if (
					event.deferHeld &&
					(event.target !== "live" || !ids.some(i => stamped(i) && i.authority === "explicit"))
				)
					reason = "Only a live explicit frame can defer custom input";
			}
			const expected = plan(s, event) as Event & Start;
			if (event.target === "side") {
				const invalid = sideStartReason(s, event);
				if (invalid) reason = invalid;
			}
			if (expected.ids.some(id => !event.ids.includes(id))) reason = "Explicit request omitted eligible held input";
			if (event.ids.some(id => !event.context.includes(id))) reason = "Provider context omitted submitted input";
			const explicit = ids.filter(i => stamped(i) && i.authority === "explicit");
			const deferred = s.run?.deferred ?? [];
			for (const i of ids)
				if (
					i.kind === "held" &&
					!explicit.some(
						e =>
							e.entryGeneration >= i.heldGeneration! &&
							(s.transcript.includes(i.id) || event.context.indexOf(e.id) < event.context.indexOf(i.id)),
					) &&
					!s.run?.controls.some(id => {
						const e = item(s, id);
						return (
							!e.activated && stamped(e) && e.authority === "explicit" && e.entryGeneration >= i.heldGeneration!
						);
					}) &&
					!deferred.some(d => d.ids.includes(i.id) && item(s, d.owner).entryGeneration >= i.heldGeneration!)
				)
					reason = "Held input lacks request-bound explicit owner";
			for (const id of event.context) {
				const i = item(s, id);
				if (i.kind === "held" && !i.carriedCount && !event.ids.includes(id)) reason = "Held history leaked";
			}
			const batchEntries = [
				...ids,
				...(event.target === "side"
					? []
					: (s.run?.controls ?? []).map(id => item(s, id)).filter(i => !i.activated)),
			];
			if (
				s.holding &&
				!batchEntries.some(i => stamped(i) && i.authority === "explicit") &&
				new Set(batchEntries.filter(i => stamped(i) && i.authority === "own").map(i => i.entryGeneration)).size > 1
			)
				reason = "Own batch crosses generations";
		}
		if (event.type === "take") {
			const r = request(s, event.request);
			if (r.target !== "side" && s.run?.id === r.runId && s.run.refused)
				reason = "A refused run reports no later provider acceptance";
		}
		if (event.type === "take") {
			const r = request(s, event.request);
			if (
				r.target === "side" &&
				r.sideId &&
				["refused", "cancelled"].includes(operation(s, r.sideId).status) &&
				!(
					operation(s, r.sideId).kind === "branch-summary" &&
					operation(s, r.sideId).summaryAbort &&
					r.startedDisposed === false
				)
			)
				reason = "Ended side operation reports no later provider acceptance";
		}
		if (event.type === "take" && request(s, event.request).status === "accepted")
			reason = "Request acceptance is not new";
		if (
			event.type === "take" &&
			[...request(s, event.request).ids, ...request(s, event.request).controls].some(
				id => item(s, id).vanished || item(s, id).place === "gone",
			)
		)
			reason = "Vanished input cannot be accepted";
		if (event.type === "take" && request(s, event.request).settled)
			reason = "Terminally settled request cannot later accept input";
		if (
			event.type === "take" &&
			!callerRequest(s, request(s, event.request)) &&
			request(s, event.request).transcriptGeneration !== s.transcriptGeneration
		)
			reason = "Request acceptance belongs to a discarded transcript";
		if (event.type === "resend") {
			const r = request(s, event.request);
			if (
				(!callerRequest(s, r) && (s.disposed || r.transcriptGeneration !== s.transcriptGeneration)) ||
				s.pendingWithhold.length ||
				r.status !== "accepted" ||
				(r.target === "side"
					? !r.sideId ||
						operation(s, r.sideId).status === "refused" ||
						operation(s, r.sideId).status === "cancelled"
					: !s.run || s.run.id !== r.runId || s.run.refused)
			)
				reason = "Resend outlived its unrefused request owner";
		}
		if (
			event.type === "take" &&
			request(s, event.request).status === "accepted" &&
			request(s, event.request).resends > 0 &&
			(callerRequest(s, request(s, event.request)) ||
				request(s, event.request).transcriptGeneration === s.transcriptGeneration) &&
			(!s.disposed || callerRequest(s, request(s, event.request)))
		)
			reason = undefined;
		if (
			event.type === "take" &&
			(event.context === undefined ||
				JSON.stringify(event.context) !== JSON.stringify(request(s, event.request).context))
		)
			reason = "Actual provider context differs from assembled request";
		if (
			(event.type === "request-stop" || event.type === "request-end") &&
			request(s, event.request).status === "accepted"
		)
			reason = "Accepted request cannot end unaccepted";
		if (
			event.type === "prepare-boundary" &&
			(!s.run?.streaming ||
				!s.run.exists ||
				s.run.pending ||
				s.run.refused ||
				!event.ids.length ||
				new Set(event.ids).size !== event.ids.length ||
				event.ids.some(id => {
					const i = item(s, id);
					return (
						i.role !== "input" ||
						i.deliveries ||
						i.vanished ||
						frozenIds(s).has(id) ||
						i.transcriptGeneration !== s.transcriptGeneration ||
						!(i.queueOrigin || i.derivedFrom || i.runOwner === s.run!.id)
					);
				}))
		)
			reason = "Boundary preparation needs current drained queued input and products";
		if (event.type === "prepare-batch") {
			const lane = preparationLane(s, event.ids, event.queue),
				claimed = claimIds(s, lane),
				p = event.claim ? s.preparations.find(p => p.id === event.claim) : undefined;
			const expected = event.heldOnly
				? []
				: claimed.length
					? claimed
					: deliverableBatch(s, lane, event.mode, event.grouping);
			if (!claimed.length && s.preparations.some(p => p.status === "claimed"))
				reason = "Dequeue commit cannot overlap another awaiting preparation";
			if (
				s.disposed ||
				(s.run && (!s.run.streaming || s.run.refused || !!s.run.pending)) ||
				(!s.run && !event.continuation && !p) ||
				new Set(event.ids).size !== event.ids.length ||
				JSON.stringify(event.ids) !== JSON.stringify(expected)
			)
				reason = "Preparation commit needs the exact ordered original claim or no-hook dequeue";
			if (
				claimed.length
					? !p ||
						p.status !== "claimed" ||
						p.queue !== lane ||
						claimed.some(
							id =>
								item(s, id).custody?.type !== "claim" ||
								(item(s, id).custody as Extract<Custody, { type: "claim" }>).operation !== event.claim,
						)
					: !!event.claim
			)
				reason = "Preparation commit must name its current claim and cannot revive a released preparation";
			if (
				p &&
				(p.runId !== (s.run?.id ?? null) ||
					(!s.run && s.continuations.find(c => c.id === p.owner)?.status !== "preparing"))
			)
				reason = "Preparation commit outlived its controller";
			const additions = carriedSurvivors(s, heldAdditions(s, event.ids), event.yieldOutcomes);
			if (event.carried && JSON.stringify(event.carried) !== JSON.stringify(additions))
				reason = "Preparation carry must equal all ready held additions eligible at this commit";
			if (!event.ids.length && !additions.length)
				reason = "Preparation commit has no deliverable original or eligible held carry";
			if (
				!s.run &&
				event.continuation &&
				s.continuations.some(c => c.id === event.continuation && c.status !== "preparing")
			)
				reason = "Idle delivery owner already ended or was adopted";
		}
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(id => {
				const i = item(s, id);
				return i.heldGeneration !== null && !i.carriedCount;
			})
		)
			reason = "Held input cannot enter transcript before carry";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(id => {
				const i = item(s, id);
				return (
					!!i.derivedFrom &&
					!s.transcript.includes(id) &&
					!i.deliveries &&
					(frozenIds(s).has(i.derivedFrom) ||
						(!!s.run && !s.run.exists && s.run.roots.includes(i.derivedFrom)) ||
						(!derivedAuthority(s, i) && !(event.ids.includes(i.derivedFrom) && stamped(item(s, i.derivedFrom)))))
				);
			})
		)
			reason = "Derived record outlived its owner";
		if (
			event.type === "fold" &&
			event.disposition === "record" &&
			event.ids.some(id => {
				const i = item(s, id);
				return (
					i.transcriptGeneration !== s.transcriptGeneration ||
					(i.resetQueued &&
						!(
							s.queues.yield.includes(id) &&
							i.heldGeneration === null &&
							!i.skipIdle &&
							["idle-yield", "prompt-idle"].includes(event.route ?? "")
						))
				);
			})
		)
			reason = "Reset-kept input must re-enter through a new request";
		if (event.type === "transcript-reset" && !event.rollback) {
			const restored = copy(s);
			if (!resetIsLive(s, event)) stopTranscriptRequests(restored);
			const personQueues =
				event.kind === "branch" || event.kind === "navigate-tree"
					? [...restored.queues.steer, ...restored.queues.followUp]
					: [];
			if (
				!resetIsLive(s, event) &&
				personQueues.some(id => item(restored, id).originKind === "explicit" && !event.keep.includes(id))
			)
				reason = "Reset lost surviving person input";
			if (
				event.keep.some(
					id =>
						!personQueues.includes(id) &&
						!resetPreserves(rawItem(s, id), event) &&
						!(event.kind !== "dispose" && restored.queues.yield.includes(id)),
				)
			)
				reason = "Reset kept discarded input";
			if (
				new Set(event.history).size !== event.history.length ||
				event.history.some(id => {
					const loaded = event.load?.find(i => i.id === id),
						i = item(s, loaded?.from ?? id);
					return (
						(!publicationIds(event).includes(id) && !loaded && (i.vanished || i.place === "gone")) ||
						event.keep.includes(id) ||
						(i.heldGeneration !== null && !i.carriedCount && !i.recorded)
					);
				})
			)
				reason = "Retained history cannot contain queued or uncarried held input";
			if ((event.kind === "new" || event.kind === "dispose") && event.history.length)
				reason = "Reset kind has no retained history";
			if (
				event.kind === "branch" &&
				event.history.some((id, index) => s.transcript[index] !== id) &&
				event.history.some((id, index) => s.providerHistory[index] !== id)
			)
				reason = "Branch history must be the retained transcript prefix";
			const load = event.load ?? [];
			if (load.length && !["navigate-tree", "switch", "btw"].includes(event.kind))
				reason = "Reset kind cannot load target history";
			if (
				new Set(load.map(i => i.id)).size !== load.length ||
				load.some(
					i =>
						s.items.some(old => old.id === i.id) ||
						!event.history.includes(i.id) ||
						(item(s, i.from).heldGeneration !== null &&
							!item(s, i.from).carriedCount &&
							!item(s, i.from).recorded),
				)
			)
				reason = "Loaded history requires fresh IDs and no uncarried held source";
			if (load.some(i => item(s, i.from).role !== "input" || !item(s, i.from).recorded))
				reason = "Loaded history must refer to a previously recorded or delivered input";
			if (event.kind === "navigate-tree") {
				let prefix = 0;
				const navigationHistory = event.history.every((id, index) => s.transcript[index] === id)
					? s.transcript
					: s.providerHistory;
				while (prefix < event.history.length && event.history[prefix] === navigationHistory[prefix]) prefix++;
				if (
					event.history
						.slice(prefix)
						.some(id => !load.some(i => i.id === id) && !publicationIds(event).includes(id))
				)
					reason = "Navigation suffix must load target history with fresh IDs";
			}
		}
		if (
			event.type === "transcript-reset" &&
			!event.rollback &&
			event.history.some(
				id =>
					!publicationIds(event).includes(id) &&
					!(event.load ?? []).some(i => i.id === id) &&
					((!(
						open(rawItem(s, id).fate)?.tag === "history" &&
						(open(rawItem(s, id).fate) as HistoryFate).parked?.id === event.sessionId
					) &&
						!s.transcript.includes(id)) ||
						!item(s, id).recorded ||
						!["input", "side"].includes(item(s, id).role) ||
						(item(s, id).transcriptGeneration !== s.transcriptGeneration &&
							!(
								open(rawItem(s, id).fate)?.tag === "history" &&
								(open(rawItem(s, id).fate) as HistoryFate).parked?.id === event.sessionId
							))),
			)
		)
			reason = "Reset history needs an existing recorded item or an explicit fresh load";
		if (event.type === "transcript-reset") {
			const records = event.history.map(id => rawItem(s, event.load?.find(i => i.id === id)?.from ?? id).recordId);
			if (new Set(records).size !== records.length) reason = "Reset history cannot duplicate one persisted record";
		}
		if (event.type === "transcript-reset") {
			const invalid = publicationReason(s, event) ?? resetReason(s, event);
			if (invalid) reason = invalid;
			if (sideResetBlocked(s, event)) reason = "Session transition waits for branch summary";
		}
		if (
			priorSafety &&
			!s.run &&
			["prepare-live", "prepare-deferred-live", "drain-build", "boundary-drain", "boundary-build"].includes(
				event.type,
			)
		)
			throw Error("Prior effect read an absent main run");
		const finalChainReason = chainRepairReason(s, event);
		if (finalChainReason) reason = finalChainReason;
		const next = observe(s, event);
		const conservation = checkObservation(s, event, next);
		return reason
			? { ok: false, state: s, violations: [...violations(next), ...conservation], reason }
			: { ok: true, state: next, violations: [...violations(next), ...conservation] };
	} catch (error) {
		return { ok: false, state: s, violations: [], reason: (error as Error).message };
	}
}
export function replay(events: Event[]): State {
	let s = initial();
	for (const [index, event] of events.entries()) {
		const r = transition(s, event);
		if (!r.ok || r.violations.length)
			throw new Error(`Event ${index + 1} ${JSON.stringify(event)}: ${r.reason ?? r.violations.join(",")}`);
		s = r.state;
	}
	return s;
}
export function stateKey(s: State): string {
	const { proof: _proof, queues: _queues, ...rest } = s;
	return JSON.stringify({
		...rest,
		lanes: { steer: s.queues.steer, followUp: s.queues.followUp, yield: s.queues.yield },
		sides: s.sides.map(op => ({ ...op, kind: "side" })),
	});
}
