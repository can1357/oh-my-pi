import * as os from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { logger, MAX_TIMER_DELAY_MS, prompt, toError, truncate } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionEvent } from "../session/agent-session-events";
import {
	LIVE_CALL_ENTRY_TYPE,
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_TRANSCRIPT_ENTRY_TYPE,
	type LiveDelegationDetails,
	type LiveTurn,
} from "../session/messages";
import agentFinalMessageTemplate from "./prompts/agent-final-message.md" with { type: "text" };
import agentUpdateTemplate from "./prompts/agent-update.md" with { type: "text" };
import liveInstructionsTemplate from "./prompts/live-instructions.md" with { type: "text" };
import {
	buildControlResult,
	buildDelegationContextAppend,
	buildLiveInitialItems,
	buildResponseSpeak,
	buildSessionContextAppend,
	buildSessionStateUpdate,
	chunkLiveContext,
	LIVE_MODEL,
	type LiveInitialItem,
	type LiveClientMessage,
	type LiveServerEvent,
} from "./protocol";
import { AssistantTurnActivity, OUTPUT_RELEASE_MS, OutputActivity } from "./output-activity";
import { listHostAudioDevices } from "./devices";
import { type RemoteAudioEndpoints, remoteAudioEndpoints } from "./remote-audio";
import { defaultLiveRoute, describeLiveRoute, type HostAudioDevices, type LiveRoute } from "./routes";
import { LIVE_VOICE_MODELS, type LiveVoiceModel } from "./models";
import {
	cfgLiveHoldContextWhileUserSpeaks,
	cfgLiveIdleStopMinutes,
	cfgLiveModel,
	cfgLiveProvider,
	liveAudioProcessing,
	liveHostDeviceChoice,
} from "./settings";
import {
	type LiveCall,
	type LiveEndpoint,
	type LiveProvider,
	LiveTransport,
	liveProviderOf,
	resolveLiveEndpoint,
	resolveLiveProvider,
} from "./transport";
import { estimateCodexLiveVoiceCost } from "./usage-cost";
import { USER_TURN_HOLD_MS, UserTurnGate } from "./user-turn-gate";
import { STENCIL_VOICE_MODEL } from "./voice-protocol";
import { VoiceTransport, type VoiceTransportOptions } from "./voice-transport";

/** Why a call on a voice model refuses audio elsewhere: only the WebRTC models reach a viewer's devices. */
const HOST_AUDIO_ONLY =
	"Grok Voice calls use this machine's microphone and speaker only; set live.model to GPT-Live for audio on a remote viewer.";
import type { LivePhase } from "../modes/view-model/apps/live-visualizer";

/** What fed an assistant answer: inter-agent senders by id (value: display label), and whether anything else did. */
interface UpdateInputs {
	senders: Map<string, string>;
	mixed: boolean;
}

/** Voice turns handed to the coding agent with each delegation: the newest ones within both caps. */
const DELEGATION_CONTEXT_MAX_TURNS = 12;
const DELEGATION_CONTEXT_MAX_CHARS = 2000;
/** Earlier session conversation the voice model starts with (`initial_items`), well within Codex's limits. */
const HISTORY_MAX_TURNS = 10;
const HISTORY_TURN_MAX_CHARS = 600;
const HISTORY_MAX_CHARS = 4000;
/** A clipped turn shorter than this carries no meaning; the older turns are dropped instead. */
const MIN_CLIPPED_TURN_CHARS = 40;
/** A route switch starts a new Codex call with the earlier session and this call's turns, within Codex's limits. */
const RECONNECT_MAX_TURNS = 40;
const RECONNECT_MAX_CHARS = 12_000;
/** This call's voice turns kept for a route switch. */
const CALL_TURNS_KEPT = 64;

/**
 * Idle periods an open agent run may hold a quiet call. A run blocked on a prompt nobody answers never
 * ends, so past this the call ends anyway; the run keeps going and its answer lands in the transcript.
 */
const IDLE_WORK_HOLD_PERIODS = 3;
/** Longest sound the microphone hears may hold a call past the moment it would end without becoming a transcript. */
const IDLE_SPEECH_GRACE_MS = 15_000;

/**
 * Whether a server event shows the call in use: speech or a reply with words, a barge-in, assistant
 * audio, a request, or a control action. Empty transcripts and turns are not use.
 */
function isCallActivity(event: LiveServerEvent): boolean {
	switch (event.type) {
		case "input_transcript.added":
		case "output_transcript.added":
			return event.item.text.trim() !== "";
		case "turn.done":
			return event.turn.transcript.trim() !== "";
		case "output_audio.delta":
			return event.audio !== "";
		case "turn.interrupted":
		case "delegation.created":
		case "control.requested":
			return true;
		default:
			return false;
	}
}

/** Incremental or final transcript for one realtime conversational turn. */
export interface LiveTranscript {
	role: "user" | "assistant";
	text: string;
	/** Monotonic role-local turn number used to coalesce streaming updates. */
	turn: number;
	final: boolean;
}

/** UI notifications emitted during a live session. */
export interface LiveSessionCallbacks {
	/** Reports connection and activity phase changes. */
	onPhase(phase: LivePhase): void;
	/** Reports clamped microphone and speaker RMS levels. */
	onLevels(input: number, output: number): void;
	/** Reports the latest available conversational transcript. */
	onTranscript(transcript: LiveTranscript | undefined): void;
	/** Reports one terminal stop, optionally carrying its cause. */
	onTerminal(error?: Error): void;
	/** Reports the media route once the call connects and after each switch or fallback. */
	onRoute?(route: LiveRoute): void;
	/** Reports the voice model the call connects on, at its start and on each switch; never for a custom endpoint. */
	onVoiceModel?(model: LiveVoiceModel): void;
}

/** Dependencies and presentation callbacks for a live session. */
export interface LiveSessionControllerOptions {
	/** Agent session that performs all delegated coding work. */
	session: AgentSession;
	/** UI callbacks for live session state. */
	callbacks: LiveSessionCallbacks;
	/** Extracts visible assistant text using the caller's normal UI rules. */
	extractAssistantText(message: AssistantMessage): string;
	/** Realtime voice id or display name; unset uses the voice selected in the user's ChatGPT account. */
	voice?: string;
	/**
	 * Template replacing the bundled live instructions; rendered with
	 * `{ username, firstName }` like the bundled prompt.
	 */
	instructions?: string;
	/**
	 * SDP offer from a caller-owned WebRTC peer that carries the microphone and speaker audio
	 * (see `LiveTransportOptions.sdpOffer`). When set, no host microphone or speaker is opened;
	 * the caller applies {@link LiveSessionController.sdpAnswer} to its peer after `start()`
	 * and handles echo cancellation itself. There is no host track to mute: `toggleMute` only
	 * moves the phase to `muted`, and the caller must silence its own microphone track while the
	 * phase is `muted`. Levels are not reported in this mode, and the route cannot change.
	 */
	sdpOffer?: string;
	/** Media route the call starts on; unset picks {@link defaultLiveRoute}. Ignored with `sdpOffer`. */
	route?: LiveRoute;
	/** Remote Tern viewers that can host the call's audio (default: the native host's TSP connection). */
	remoteAudio?: RemoteAudioEndpoints;
	/** This machine's audio devices (default: the native audio backend's). */
	hostDevices?: () => HostAudioDevices;
}

function clampLevel(level: number): number {
	if (!Number.isFinite(level) || level <= 0) return 0;
	return Math.min(1, level);
}

/** How long after its answer a repeated request is still closed without running again. */
const ANSWER_REPLAY_MS = 60_000;

/** The final for a repeated request whose answer already went out: closes its id without a second readout. */
const REPEAT_ANSWERED_NOTE =
	"This repeats the request answered just before, which you have already told the user about. Nothing new to report.";

/** A delegation that ran, with the caller input count when it was made and the answer it got, if any. */
interface DelegationRecord {
	id: string;
	request: string;
	userInputs: number;
	/** The media generation (see {@link LiveSessionController.#mediaGeneration}) the voice holds this request on. */
	generation: number;
	answer?: string;
	/** When `answer` went out (`Date.now()`); a repeat after {@link ANSWER_REPLAY_MS} runs. */
	answeredAt?: number;
	/** The id the answer went out, or is held, against: the newest id the voice holds for the request. */
	answerTarget?: string;
}

/** Comparable form of spoken text: case, punctuation, and spacing differ between transcript and request. */
function normalizeSpeech(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/** Shortens `text` to at most `max` characters, keeping its start and end without cutting a surrogate pair. */
function clipText(text: string, max: number): string {
	if (text.length <= max) return text;
	const half = Math.floor((max - 3) / 2);
	let tail = text.length - half;
	const unit = text.charCodeAt(tail);
	if (unit >= 0xdc00 && unit <= 0xdfff) tail += 1;
	return `${truncate(text, half, "")} … ${text.slice(tail)}`;
}

/** The newest turns within `maxTurns` and `maxChars` (each clipped to `turnChars`), oldest first. */
function newestTurns(turns: readonly LiveTurn[], maxTurns: number, maxChars: number, turnChars = maxChars): LiveTurn[] {
	const kept: LiveTurn[] = [];
	let remaining = maxChars;
	for (let index = turns.length - 1; index >= 0 && kept.length < maxTurns; index -= 1) {
		const turn = turns[index];
		if (!turn) continue;
		const budget = Math.min(turnChars, remaining);
		if (budget < Math.min(MIN_CLIPPED_TURN_CHARS, turn.text.length)) break;
		const text = clipText(turn.text, budget);
		kept.push({ role: turn.role, text });
		remaining -= text.length;
	}
	return kept.reverse();
}

/** The attempt failed or was aborted; the loop retries or continues it without a pause. */
function isFailed(message: AssistantMessage): boolean {
	return message.stopReason === "error" || message.stopReason === "aborted";
}

/** Every delegation id the voice holds for these pending requests: their own and the duplicates folded into them. */
function requestIds(entries: readonly { id: string; duplicates: readonly string[] }[]): string[] {
	return entries.flatMap(entry => [entry.id, ...entry.duplicates]);
}

/** Context that is only valid on the media it was made for: progress, and the note closing a repeated id. */
function endsWithMedia(item: HeldContext): boolean {
	return item.kind === "progress" || (item.kind === "final" && item.originOnly === true);
}

/** A run's first final message for a request, with the final messages that followed it. */
interface HeldAnswer {
	delegationId: string;
	text: string;
	key: string;
	/** Media generation of the request, kept because a route switch can end its pending entry before the answer goes. */
	generation: number;
	/** `source`: the label of the one agent that fed the message, fixed when it was held; empty if none or unclear. */
	later: { text: string; key: string; source: string }[];
}

/** The model loop goes on after this message (tool calls, a paused turn): progress, not an answer. */
function isProgress(message: AssistantMessage): boolean {
	if (message.stopReason === "toolUse" || message.stopDetails?.type === "pause_turn") return true;
	// Calls Cursor already ran do not continue the loop.
	return (
		(message.stopReason === "stop" || message.stopReason === "length") &&
		message.content.some(part => part.type === "toolCall" && !isCursorExecResolved(part))
	);
}

/**
 * Context for the voice that waits in the hold. It keeps the logical kind and text, not wire
 * messages, so a route switch can still turn an obsolete reply into an update. An update keeps the
 * label of the agent that fed it (`source`, empty if none), so the label survives the wait.
 */
type HeldContext =
	| { kind: "progress"; delegationId: string; text: string; generation: number }
	| { kind: "final"; delegationId: string; text: string; speak: boolean; generation: number; originOnly?: true }
	| { kind: "update"; text: string; source: string };

/** Identity of an assistant message across event snapshots, which copy the message object. */
function answerKey(message: AssistantMessage, text: string): string {
	return `${message.timestamp}\u0000${text}`;
}

function userText(message: AgentMessage): string {
	if (message.role !== "user" || message.synthetic) return "";
	if (typeof message.content === "string") return message.content.trim();
	let text = "";
	for (const part of message.content) {
		if (part.type === "text") text += `${text ? "\n" : ""}${part.text}`;
	}
	return text.trim();
}

function currentUser(): { username: string; firstName: string } {
	let username = "user";
	try {
		const candidate = os.userInfo().username.trim();
		if (candidate) username = candidate;
	} catch {
		// Sandboxed runtimes may not expose OS account information.
	}
	const firstPart = username.split(/[._\-\s]+/).find(part => part.length > 0);
	return { username, firstName: firstPart ?? "there" };
}

/** Coordinates the realtime conversational surface with normal AgentSession turns. */
export class LiveSessionController {
	readonly #session: AgentSession;
	readonly #callbacks: LiveSessionCallbacks;
	readonly #extractAssistantText: (message: AssistantMessage) => string;
	readonly #voice: string | undefined;
	readonly #instructionsTemplate: string;
	readonly #sdpOffer: string | undefined;

	#transport: LiveCall | undefined;
	/** The custom server set by `live.endpoint`, resolved at start; unset uses {@link #voiceModel}. */
	#endpoint: LiveEndpoint | undefined;
	/** The voice model of a call without a custom endpoint, resolved at start and moved by {@link switchModel}. */
	#voiceModel: LiveVoiceModel | undefined;
	readonly #transportAbort = new AbortController();
	/**
	 * Aborts a remote viewer's pending `live-offer` when the call stops. (The native peer's own
	 * microphone open, which macOS can hold behind a permission prompt, ends with its transport.)
	 */
	readonly #connectAbort = new AbortController();
	readonly #callId = Symbol("live voice call");
	readonly #callRecordId = crypto.randomUUID();
	#mediaIndex = 0;
	readonly #remoteAudio: RemoteAudioEndpoints;
	readonly #hostDevices: () => HostAudioDevices;
	readonly #requestedRoute: LiveRoute | undefined;
	/** Route of the current media; undefined with a caller-owned `sdpOffer` peer. */
	#route: LiveRoute | undefined;
	/** The remote viewer's media connection token while the route is remote. */
	#remoteCall: string | undefined;
	/** A route or model switch is reconnecting the media. */
	#reconnecting = false;
	/**
	 * Route switches begun and not yet finished; counted from before their first await. While any is
	 * running the hold keeps context queued, because the media it would go out on is not final.
	 */
	#switchesInFlight = 0;
	/** Final answers that completed while a switch was open; they are decided once it has settled. */
	#finalsHeldForSwitch: HeldContext[] = [];
	/**
	 * Identity of the media the voice's delegation ids live on: raised when a switch has been validated and starts
	 * replacing the media, never earlier, so a refused switch leaves every id valid. A request keeps the generation
	 * it was made on, so its ids never reach a later media, and a reused id on new media is a different request.
	 * Context is kept in its logical form until it is sent, and the send chain decides then, after any switch
	 * ahead of it has settled, by kind:
	 * - progress: dropped once its generation is not the current one (also on abort);
	 * - final: becomes a speakable update once its generation is not the current one, also when it arrives later;
	 * - update: kept, and waits for quiet while a switch runs;
	 * - on stop everything is dropped; a new call is a new controller with an empty hold.
	 */
	#mediaGeneration = 0;
	/** Rendered live instructions, shared by every server call of this session. */
	#instructions = "";
	/** The session's conversation before the call, seeding each of its server calls. */
	#priorHistory: LiveTurn[] = [];
	/** This call's finished voice turns, seeding a switch's new server call. */
	readonly #callTurns: LiveTurn[] = [];
	#unsubscribeSession: (() => void) | undefined;
	#sendChain: Promise<void> = Promise.resolve();
	#stopPromise: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#terminalEmitted = false;
	#failure: Error | undefined;
	#muted = false;
	#phase: LivePhase = "connecting";
	#inputLevel = 0;
	#outputLevel = 0;
	/** Last pair passed to `onLevels`; repeated identical levels are not re-emitted. */
	#emittedInputLevel = -1;
	#emittedOutputLevel = -1;
	/** Delegations still awaiting their final answer, oldest first. */
	readonly #pendingDelegations: { id: string; whileBusy: boolean; duplicates: string[]; record: DelegationRecord }[] =
		[];
	/** The call's latest delegation that ran, for spotting a repeat the voice model sends by itself. */
	#lastDelegation: DelegationRecord | undefined;
	/** Caller inputs seen in this media session: every user transcript fragment and finished user turn. */
	#userInputs = 0;
	/** Pending delegation the streaming assistant message answers, snapshotted at its start. */
	#answering: string | undefined;
	/**
	 * Answer held for delivery when the run ends or pauses, unless a newer delegation retires it sooner.
	 * The first final message of a run stays the answer; `later` are the run's further final messages,
	 * replies to input injected mid-run (other agents messaging the session), sent as updates after it.
	 * Tradeoff: the model cannot say which request a message answers, so a reply to input that refines the
	 * request itself (the user steering by typing) also arrives as an update, not as the answer.
	 */
	#candidate: HeldAnswer | undefined;
	/** Inputs that reached the session but no assistant message has started on yet. */
	#pendingInputs: UpdateInputs = { senders: new Map(), mixed: false };
	/**
	 * Inputs behind the answer being produced; dropped once it is delivered or the caller speaks. A message held
	 * for later (see {@link #candidate}) takes its share when it is held, so its label survives the wait.
	 */
	#answerInputs: UpdateInputs = { senders: new Map(), mixed: false };
	/** {@link answerKey}s of assistant messages already delivered as final answers. */
	readonly #deliveredAnswers = new Set<string>();
	/** Finished voice turns since the previous delegation. */
	#voiceTurns: LiveTurn[] = [];
	/** Latest delegation whose own spoken turn had not finished when it was created. */
	#awaitingRequestTurn: { delegationId: string; request: string } | undefined;
	/** Whether the call's start was recorded in the session, so its end is too. */
	#callRecorded = false;
	/** Voice id the call opened with, for logs and the session record; `default` is the account's selection. */
	#voiceInUse = "default";
	/** Active tools currently running in the coding agent, for custom-endpoint live state snapshots. */
	readonly #activeTools = new Map<string, { name: string; intent?: string }>();
	/** Last few completed tool outcomes (newest last), for custom-endpoint live state snapshots. */
	readonly #recentTools: string[] = [];
	/** Last live-state text sent to a custom endpoint, to skip redundant updates. */
	#lastSentLiveState = "";
	#userTranscript = "";
	#assistantTranscript = "";
	#userTranscriptFinal = false;
	#assistantTranscriptFinal = false;
	#userTranscriptTurn = 0;
	/** The user transcript turn whose partial words last opened the gate. */
	#userSpeechTurn = 0;
	#assistantTranscriptTurn = 0;
	#lastTranscript: LiveTranscript | undefined;
	/** `live.idleStopMinutes` for this call; 0 until it connects, and for a caller-owned peer. */
	#idleMinutes = 0;
	/** `performance.now()` of the last sign of use; the call idles out one period after it. */
	#lastActivityAt = 0;
	/** Wakes at {@link #idleWakeAt} to check for idleness. */
	#idleTimer: NodeJS.Timeout | undefined;
	/** `performance.now()` {@link #idleTimer} wakes at; `Infinity` while unarmed. */
	#idleWakeAt = Number.POSITIVE_INFINITY;
	/** Stops following changes to `live.idleStopMinutes`. */
	#unlistenIdleStop: (() => void) | undefined;
	/** Minutes of quiet after which the idle stop ended the call. */
	#endedIdleAfterMinutes: number | undefined;
	/** The idle stop already waited once this idle period to deliver held context; the next wake ends the call. */
	#idleDeferred = false;
	/** The microphone hearing sound, so an idle deadline does not cut off words not transcribed yet. */
	readonly #inputActivity = new OutputActivity(() => {});
	readonly #outputActivity = new OutputActivity(() =>
		this.#guardEvent(() => {
			if (this.#pendingDelegations.length === 0) this.#refreshAudioPhase();
			this.#noteActivity();
			// Updates held for the voice's own speech go out once it falls quiet.
			this.#contextGate?.recheck();
		}),
	);
	/** Assistant speech from transcript events, for caller-owned audio that reports no output levels; gate only. */
	readonly #assistantActivity = new AssistantTurnActivity(() => this.#guardEvent(() => this.#contextGate?.recheck()));
	/** Holds delegation context and updates while the user speaks (`live.holdContextWhileUserSpeaks`); unset sends at once. */
	#contextGate: UserTurnGate<HeldContext> | undefined;

	constructor(options: LiveSessionControllerOptions) {
		this.#session = options.session;
		this.#callbacks = options.callbacks;
		this.#extractAssistantText = options.extractAssistantText;
		this.#voice = options.voice?.trim() || undefined;
		this.#instructionsTemplate = options.instructions ?? liveInstructionsTemplate;
		this.#sdpOffer = options.sdpOffer;
		this.#requestedRoute = options.route;
		this.#remoteAudio = options.remoteAudio ?? remoteAudioEndpoints;
		this.#hostDevices = options.hostDevices ?? listHostAudioDevices;
	}

	/** The call's media route; undefined before it connects and with a caller-owned `sdpOffer` peer. */
	get route(): LiveRoute | undefined {
		return this.#route;
	}

	/** The voice model the call runs on; undefined until its start resolves it and on a custom endpoint, which picks its own. */
	get voiceModel(): LiveVoiceModel | undefined {
		return this.#voiceModel;
	}

	/** Current realtime call phase. */
	get phase(): LivePhase {
		return this.#phase;
	}

	/** Whether microphone input is currently muted. */
	get muted(): boolean {
		return this.#muted;
	}

	/** Minutes of quiet after which `live.idleStopMinutes` ended the call; undefined when anything else ended it. */
	get endedIdleAfterMinutes(): number | undefined {
		return this.#endedIdleAfterMinutes;
	}

	/**
	 * SDP answer for the caller's peer in an `sdpOffer` session. It exists as soon as the offer is
	 * signaled, before the control socket connects, so apply it only after `start()` resolves.
	 */
	get sdpAnswer(): string | undefined {
		return this.#transport?.sdpAnswer;
	}

	/** Connects the realtime surface and starts microphone streaming (or, with `sdpOffer`, only signaling). */
	async start(): Promise<void> {
		if (this.#stopped) {
			throw (
				this.#failure ?? new Error("This live session has already stopped; create a new controller to reconnect.")
			);
		}
		if (this.#started) return;
		this.#started = true;
		this.#emitPhase("connecting", true);
		this.#emitTranscript(undefined);
		if (this.#stopped) {
			throw this.#failure ?? new Error("The live session stopped while starting.");
		}

		try {
			this.#endpoint = await resolveLiveEndpoint(this.#session.settings);
			if (!this.#endpoint) this.#voiceModel = await this.#resolveVoiceModel();
			if (this.#socketAudio && (this.#sdpOffer !== undefined || this.#requestedRoute?.kind === "remote")) {
				throw new Error(HOST_AUDIO_ONLY);
			}
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while starting.");
			}
			if (cfgLiveHoldContextWhileUserSpeaks.get(this.#session.settings)) {
				this.#contextGate = new UserTurnGate<HeldContext>(
					item => this.#guardEvent(() => this.#dispatchContext(item)),
					() => this.#switchesInFlight > 0 || this.#outputActivity.active || this.#assistantActivity.active,
				);
			}
			this.#assertProviderAllowed();
			if (this.#voiceModel) this.#callbacks.onVoiceModel?.(this.#voiceModel);
			this.#unsubscribeSession = this.#session.subscribe(event =>
				this.#guardEvent(() => this.#handleSessionEvent(event)),
			);
			this.#instructions = prompt.render(this.#instructionsTemplate, currentUser());
			this.#priorHistory = this.#sessionHistory();
			const route =
				this.#sdpOffer === undefined
					? (this.#requestedRoute ??
						defaultLiveRoute(
							this.#socketAudio ? { endpoints: [], active: undefined } : this.#remoteAudio.state(),
							this.#hostDevices(),
							liveHostDeviceChoice(this.#session.settings),
						))
					: undefined;
			const connecting = this.#connectMedia(route, buildLiveInitialItems(this.#priorHistory));
			// Sends queued while the media connects wait for it, as they do during a switch.
			this.#sendChain = connecting.catch(() => {});
			await connecting;
			this.#voiceInUse = this.#transport?.voice ?? "default";
			logger.info("Live call started", {
				voice: this.#voiceInUse,
				endpoint: this.#endpoint?.baseUrl ?? this.#provider,
				model: this.#model(),
			});
			this.#callRecorded = true;
			this.#persist(LIVE_CALL_ENTRY_TYPE, {
				event: "start",
				callId: this.#callRecordId,
				voice: this.#voiceInUse,
				model: this.#model(),
			});
			if (route) this.#recordRoute(route, "default");
			this.#refreshAudioPhase();
			this.#startIdleStop();
		} catch (cause) {
			const error = toError(cause);
			// A stop during startup owns the terminal callback; it is not a failure of the start.
			if (!this.#stopped) this.#reportFailure(error);
			await this.stop();
			throw error;
		}
	}

	/** Toggles microphone capture while leaving output and the session connected. */
	toggleMute(): void {
		if (this.#stopped) return;
		this.#muted = !this.#muted;
		// Remote audio reports no levels, so a mute must not emit a `(0, 0)` pair either.
		if (this.#muted && this.#sdpOffer === undefined) {
			this.#inputLevel = 0;
			this.#emitLevels();
		}
		this.#refreshAudioPhase();
		this.#noteActivity();
		const remoteCall = this.#remoteCall;
		if (remoteCall) {
			void this.#remoteAudio.mute(remoteCall, this.#muted).catch(cause => {
				// A viewer that left reports `live-ended`, which falls back; a live one that cannot mute is a failure.
				if (this.#remoteCall === remoteCall) this.#reportFailure(toError(cause));
			});
			return;
		}
		const transport = this.#transport;
		if (transport) {
			void transport.setMuted(this.#muted).catch(cause => this.#reportFailure(toError(cause)));
		}
	}

	/**
	 * Moves the call's microphone and speaker to `route` by {@link #reconnect}ing.
	 *
	 * Rejects, the call going on, when the call's model cannot use `route`; a failed reconnect ends the call.
	 */
	switchRoute(route: LiveRoute): Promise<void> {
		return this.#reconnect({ route }, "switch");
	}

	/**
	 * Continues the call on voice model `model` (and its service) by {@link #reconnect}ing.
	 *
	 * Rejects, the call going on, while the call still connects, on a custom endpoint, or when `model` cannot
	 * use the call's route or offline mode does not reach it; a failed reconnect ends the call.
	 */
	switchModel(model: LiveVoiceModel): Promise<void> {
		return this.#reconnect({ model }, "switch");
	}

	/**
	 * Replaces the media with a new server call on `to`, seeded with the session's earlier conversation and
	 * this call's voice turns; requests still pending on the old call are retired, their answers reaching the
	 * voice as updates.
	 */
	async #reconnect(to: { route?: LiveRoute; model?: LiveVoiceModel }, reason: "switch" | "fallback"): Promise<void> {
		if (this.#stopped) return;
		if (!this.#started || this.#sdpOffer !== undefined) {
			throw new Error("This live call's audio cannot move: its peer belongs to the caller");
		}
		if (to.model && this.#endpoint) throw new Error("The server at live.endpoint picks this call's voice model");
		// The start records the call once its first media is up; until then there is none to replace.
		if (to.model && !this.#callRecorded) throw new Error("This live call is still connecting");
		this.#switchesInFlight += 1;
		// Sends already queued go out on the old call first; ones queued meanwhile wait for the new one and are
		// decided then: if the switch was refused they are unchanged, otherwise their media is gone.
		const previous = this.#sendChain;
		let replacing = false;
		const switching = (async () => {
			await previous;
			if (this.#stopped) return;
			const route = to.route ?? this.#route;
			const model = to.model ?? this.#voiceModel;
			if (!route) throw new Error("This live call is still connecting");
			if (model === STENCIL_VOICE_MODEL && route.kind === "remote") throw new Error(HOST_AUDIO_ONLY);
			this.#assertProviderAllowed(model);
			replacing = true;
			this.#reconnecting = true;
			this.#refreshAudioPhase();
			// Everything pending or held, and requests made while the switch waited, belong to the media about to
			// close (a request answered before the switch has left the pending list, but its held reply is still
			// the old media's).
			this.#retireMedia();
			// A finished answer held for the run's end stays held; it keeps its generation and goes out as an
			// update when the run ends, so no pending entry is needed for it.
			const retired = requestIds(this.#pendingDelegations.splice(0));
			// The new media session may reuse delegation ids, so the earlier record means nothing there.
			this.#lastDelegation = undefined;
			this.#answering = undefined;
			// The caller's stored words belong to the old media: the new media's first partial, even with the same
			// words, is new speech and must open the gate.
			this.#userTranscript = "";
			this.#userTranscriptFinal = false;
			logger.info("Live call switching", {
				from: this.#route ? describeLiveRoute(this.#route) : undefined,
				to: describeLiveRoute(route),
				fromModel: this.#voiceModel,
				toModel: model,
				reason,
				retiredDelegations: retired,
			});
			const closeError = await this.#closeMedia(true);
			if (closeError) logger.warn("Closing the previous live media failed", { error: closeError.message });
			if (this.#stopped) return;
			const turns = newestTurns(
				[...this.#priorHistory, ...this.#callTurns],
				RECONNECT_MAX_TURNS,
				RECONNECT_MAX_CHARS,
				HISTORY_TURN_MAX_CHARS,
			);
			if (to.model) {
				this.#voiceModel = to.model;
				this.#callbacks.onVoiceModel?.(to.model);
			}
			await this.#connectMedia(route, buildLiveInitialItems(turns));
			this.#voiceInUse = this.#transport?.voice ?? "default";
			this.#recordRoute(route, reason);
		})();
		this.#sendChain = switching.catch(() => {});
		try {
			await switching;
		} catch (cause) {
			const error = toError(cause);
			if (replacing && !this.#stopped) this.#reportFailure(error);
			throw error;
		} finally {
			this.#reconnecting = false;
			this.#switchesInFlight -= 1;
			// An accepted switch turns them into updates that wait in the hold again, a refused one keeps their id.
			if (this.#switchesInFlight === 0)
				for (const item of this.#finalsHeldForSwitch.splice(0)) this.#sendContext(item);
			this.#refreshAudioPhase();
			this.#noteActivity();
			// Context that waited out the last switch goes only if the user is quiet on the new call.
			this.#contextGate?.recheck();
		}
	}

	/** Starts a new media generation and converts what is held for the media before it (see {@link #mediaGeneration}). */
	#retireMedia(): void {
		this.#mediaGeneration += 1;
		this.#contextGate?.rewrite(held => {
			const { item } = held;
			if (item.kind === "update") return held;
			if (endsWithMedia(item)) return undefined;
			return { item: { kind: "update", text: item.text, source: "" }, waitForQuiet: true };
		});
	}

	/**
	 * Opens the media for `route`: the remote viewer's peer (its offer, then the answer), or the
	 * native peer and host microphone; with a caller-owned `sdpOffer`, signaling only.
	 */
	async #connectMedia(route: LiveRoute | undefined, initialItems: readonly LiveInitialItem[]): Promise<void> {
		let sdpOffer = this.#sdpOffer;
		let remoteCall: string | undefined;
		if (route?.kind === "remote") {
			const call = crypto.randomUUID();
			remoteCall = call;
			sdpOffer = await this.#remoteAudio
				.offer(
					call,
					route.endpoint,
					{
						onLevels: (input, output) =>
							this.#guardEvent(() => {
								if (this.#remoteCall === call) this.#handleLevels(input, output);
							}),
						onEnded: error => this.#guardEvent(() => this.#handleRemoteEnded(call, route, error)),
					},
					this.#connectAbort.signal,
				)
				.catch((cause: unknown) => {
					// Ending the call aborts a pending offer (an offer arriving later is closed by the
					// remote audio service): surface the stop, not the AbortError.
					throw this.#stopped ? (this.#failure ?? new Error("The live session stopped while connecting.")) : cause;
				});
			if (this.#stopped) {
				// The stop's cleanup has run without this viewer peer: close it without waiting.
				void this.#remoteAudio.close(call).catch(() => {});
				throw this.#failure ?? new Error("The live session stopped while connecting.");
			}
			// The call owns the viewer's peer only once it has an offer: stop never waits on a pending one.
			this.#remoteCall = call;
		}
		const options: VoiceTransportOptions = {
			authStorage: this.#session.modelRegistry.authStorage,
			sessionId: this.#session.sessionId,
			instructions: this.#instructions,
			voice: this.#voice,
			initialItems,
			// The native peer owns the host microphone: its echo cancellation needs the speaker's output.
			hostAudio:
				route?.kind === "host"
					? {
							inputDeviceId: route.inputDevice,
							outputDeviceId: route.outputDevice,
							...liveAudioProcessing(this.#session.settings),
						}
					: undefined,
			signal: this.#transportAbort.signal,
			callbacks: {
				// A replaced call's late events belong to no media of this session.
				onEvent: event =>
					this.#guardEvent(() => {
						if (this.#transport === transport) this.#handleLiveEvent(event);
					}),
				onLevels: (input, output) =>
					this.#guardEvent(() => {
						if (this.#transport === transport) this.#handleLevels(input, output);
					}),
			},
		};
		const transport: LiveCall = this.#socketAudio
			? new VoiceTransport(options)
			: new LiveTransport({ ...options, endpoint: this.#endpoint, provider: this.#provider, sdpOffer });
		this.#transport = transport;
		this.#mediaIndex += 1;
		this.#route = route;
		await transport.connect();
		if (this.#stopped) throw this.#failure ?? new Error("The live session stopped while connecting.");
		this.#assertProviderAllowed();
		if (remoteCall) {
			const answer = transport.sdpAnswer;
			if (answer === undefined) throw new Error("The live server returned no SDP answer for the remote viewer");
			await this.#remoteAudio.answer(remoteCall, answer);
			if (this.#muted) await this.#remoteAudio.mute(remoteCall, true);
		} else if (this.#muted) {
			await transport.setMuted(true);
		}
		if (this.#stopped) throw this.#failure ?? new Error("The live session stopped before its audio started.");
	}

	/**
	 * Collect the provider's final usage while the viewer's media peer is still attached.
	 * Returns the first failure; a remote close that fails is only logged (its owner may be gone).
	 */
	async #closeMedia(graceful: boolean): Promise<Error | undefined> {
		let failure: Error | undefined;
		const remoteCall = this.#remoteCall;
		const transport = this.#transport;
		const mediaIndex = this.#mediaIndex;
		this.#remoteCall = undefined;
		this.#transport = undefined;
		// The next call's server has seen no state yet.
		this.#lastSentLiveState = "";
		if (transport) {
			try {
				await transport.close(graceful);
			} catch (cause) {
				failure = toError(cause);
			}
			const report = transport.usage;
			if (report) {
				try {
					const provider = this.#endpoint ? "custom" : this.#provider;
					const estimate = provider === "codex" ? estimateCodexLiveVoiceCost(report.usage.seconds) : undefined;
					this.#persist(LIVE_CALL_ENTRY_TYPE, {
						event: "usage",
						callId: this.#callRecordId,
						mediaIndex,
						provider,
						...report,
						...(estimate ? { estimate } : {}),
					});
				} catch (cause) {
					failure ??= toError(cause);
				}
			}
		}
		if (remoteCall) {
			await this.#remoteAudio.close(remoteCall).catch((cause: unknown) => {
				logger.debug("Closing the remote live audio failed", { error: toError(cause).message });
			});
		}
		return failure;
	}

	#recordRoute(route: LiveRoute, reason: "default" | "switch" | "fallback"): void {
		const description = describeLiveRoute(route);
		logger.info("Live route", { route: description, reason });
		this.#persist(LIVE_CALL_ENTRY_TYPE, {
			event: "route",
			callId: this.#callRecordId,
			mediaIndex: this.#mediaIndex,
			voice: this.#voiceInUse,
			model: this.#model(),
			route: description,
			reason,
			...(route.kind === "remote"
				? { endpoint: route.endpoint }
				: { inputDevice: route.inputDevice ?? "default", outputDevice: route.outputDevice ?? "default" }),
		});
		this.#callbacks.onRoute?.(route);
	}

	/** Microphone (after processing) and speaker levels from the native peer or the remote viewer. */
	#handleLevels(input: number, output: number): void {
		this.#inputLevel = this.#muted ? 0 : clampLevel(input);
		this.#outputLevel = clampLevel(output);
		this.#outputActivity.observe(this.#outputLevel);
		this.#inputActivity.observe(this.#inputLevel);
		this.#emitLevels();
		if (this.#pendingDelegations.length === 0) this.#refreshAudioPhase();
	}

	/** The remote viewer's media ended: continue on the host's devices, or end the call when it has none. */
	#handleRemoteEnded(call: string, route: Extract<LiveRoute, { kind: "remote" }>, error: string | undefined): void {
		if (this.#remoteCall !== call) return;
		// Its owner is gone: there is nothing left to close on the viewer.
		this.#remoteCall = undefined;
		logger.warn("Live remote audio ended", { endpoint: route.label, error });
		const cause = error ? `: ${error}` : "";
		if (this.#hostDevices().inputs.length === 0) {
			this.#reportFailure(
				new Error(`The live call's audio on ${route.label} ended${cause}, and this machine has no microphone.`),
			);
			return;
		}
		// A failed fallback already ended the call with its error.
		const host: LiveRoute = { kind: "host", ...liveHostDeviceChoice(this.#session.settings) };
		void this.#reconnect({ route: host }, "fallback").catch(() => {});
	}

	/** Stops recording, closes the live session, and emits one terminal callback. */
	stop(): Promise<void> {
		if (!this.#stopPromise) this.#stopPromise = this.#stop();
		return this.#stopPromise;
	}

	async #stop(): Promise<void> {
		this.#stopped = true;
		this.#connectAbort.abort();
		if (this.#session.activeVoiceCall === this.#callId) this.#session.activeVoiceCall = undefined;
		if (this.#phase === "connecting" || this.#reconnecting || !this.#providerAllowed()) {
			this.#transportAbort.abort();
		}
		this.#outputActivity.dispose();
		this.#inputActivity.dispose();
		this.#clearIdleTimer();
		this.#unlistenIdleStop?.();
		this.#unlistenIdleStop = undefined;
		this.#assistantActivity.dispose();
		// Context held for a voice that is going away is dropped, not sent into the closing call.
		this.#contextGate?.dispose();
		this.#unsubscribeSession?.();
		this.#unsubscribeSession = undefined;
		// Until the call is up its own connect holds the chain, and only closing the media ends that.
		if (this.#callRecorded) await this.#sendChain;
		const sendClose = !this.#transportAbort.signal.aborted && this.#providerAllowed();
		let cleanupError = await this.#closeMedia(sendClose);
		this.#transportAbort.abort();

		const error = this.#failure ?? cleanupError;
		const reason = error ? "error" : this.#endedIdleAfterMinutes !== undefined ? "idle" : "ended";
		logger.info("Live call stopped", { reason, error: error?.message });
		if (this.#callRecorded) {
			try {
				this.#persist(LIVE_CALL_ENTRY_TYPE, {
					event: "end",
					callId: this.#callRecordId,
					voice: this.#voiceInUse,
					model: this.#model(),
					...(error ? { error: error.message } : {}),
					...(reason === "idle" ? { reason } : {}),
				});
			} catch (cause) {
				cleanupError ??= toError(cause);
			}
		}

		if (cleanupError) this.#emitPhaseSafely("error");
		this.#emitTerminal(cleanupError);
	}

	#persist(customType: string, data: object): void {
		this.#session.sessionManager.appendCustomEntry(customType, data);
	}

	/** The session's recent visible conversation, so a call started mid-session is in context. */
	#sessionHistory(): LiveTurn[] {
		const turns: LiveTurn[] = [];
		const messages = this.#session.messages;
		for (let index = messages.length - 1; index >= 0 && turns.length < HISTORY_MAX_TURNS; index -= 1) {
			const turn = this.#historyTurn(messages[index]);
			if (turn) turns.push(turn);
		}
		turns.reverse();
		return newestTurns(turns, HISTORY_MAX_TURNS, HISTORY_MAX_CHARS, HISTORY_TURN_MAX_CHARS);
	}

	#historyTurn(message: AgentMessage | undefined): LiveTurn | undefined {
		if (!message) return undefined;
		let turn: LiveTurn | undefined;
		if (message.role === "user") {
			turn = { role: "user", text: userText(message) };
		} else if (
			message.role === "custom" &&
			message.customType === LIVE_DELEGATION_MESSAGE_TYPE &&
			typeof message.content === "string"
		) {
			turn = { role: "user", text: message.content.trim() };
		} else if (message.role === "assistant") {
			turn = { role: "assistant", text: this.#extractAssistantText(message).trim() };
		}
		return turn?.text ? turn : undefined;
	}

	#guardEvent(handler: () => void): void {
		if (this.#stopped) return;
		try {
			handler();
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#handleLiveEvent(event: LiveServerEvent): void {
		if (isCallActivity(event)) this.#noteActivity();
		switch (event.type) {
			case "session.started":
				// Mute wins over server-driven phases: a remote peer treats any other phase as unmuted.
				this.#refreshAudioPhase();
				this.#pushLiveState();
				break;
			case "session.updated":
			case "output_audio.delta":
				break;
			case "unknown":
				logger.debug("Live server event ignored", { wireType: event.wireType });
				break;
			case "input_transcript.added":
				this.#addTranscript("user", event.item.text);
				break;
			case "output_transcript.added":
				this.#addTranscript("assistant", event.item.text);
				break;
			case "turn.done":
				if (event.turn.role === "user") this.#userInputs += 1;
				// Before transcript deduplication: a repeated "Okay." is still a new caller turn.
				if (event.turn.role === "user" && event.turn.transcript.trim()) this.#callerSpoke();
				if (event.turn.role === "user") this.#contextGate?.turnDone();
				else this.#assistantActivity.turnEnded();
				this.#finishTranscript(event.turn.role, event.turn.transcript);
				break;
			case "delegation.created":
				this.#handleDelegation(event);
				break;
			case "control.requested":
				this.#handleControlRequest(event);
				break;
			case "turn.interrupted":
				this.#handleTurnInterrupted(event);
				break;
			case "error":
				this.#reportFailure(new Error(event.message));
				break;
		}
	}

	/** Executes a Thinker-requested control action directly on AgentSession and returns a compact summary. */
	#handleControlRequest(event: Extract<LiveServerEvent, { type: "control.requested" }>): void {
		const { call_id: callId, control } = event;
		logger.info("Live control request", { callId, action: control.action });
		// The result goes out only if no switch replaced the call meanwhile, also one still waiting ahead of it.
		const askedOn = this.#mediaGeneration;
		void (async () => {
			let output: string;
			try {
				switch (control.action) {
					case "abort": {
						if (this.#session.isStreaming) {
							// Retire the requests before awaiting: the abort ends the run, and its `agent_end` must not
							// promote their progress to a final answer. Held progress and replies for them are dropped
							// (the safe choice over converting them); independent updates stay.
							const aborted = new Set(requestIds(this.#pendingDelegations));
							const generation = this.#mediaGeneration;
							// The run's finished answer and its updates reach the hold first; the aborted request's own
							// reply is dropped below with its progress, the updates stay.
							const finished = this.#candidate;
							this.#candidate = undefined;
							if (finished) {
								// The aborted request's answer was never sent and is not now; the run's later messages
								// are replies to other agents and still go out, in order.
								this.#deliveredAnswers.add(finished.key);
								for (const { text, key, source } of finished.later) this.#deliverUpdate(text, key, source);
							}
							// A repeat of an aborted request is a new request, not a replay of its dropped answer; the
							// answered request of an earlier run stays replayable when only foreign work is aborted.
							const lastRecord = this.#lastDelegation;
							if (lastRecord && this.#pendingDelegations.some(entry => entry.record === lastRecord)) {
								this.#lastDelegation = undefined;
							}
							this.#pendingDelegations.length = 0;
							this.#answering = undefined;
							this.#contextGate?.rewrite(held =>
								held.item.kind !== "update" &&
								held.item.generation === generation &&
								aborted.has(held.item.delegationId)
									? undefined
									: held,
							);
							await this.#session.abort();
							this.#activeTools.clear();
							this.#refreshAudioPhase();
							output = "Aborted the running agent task.";
						} else {
							output = "No agent task is currently running.";
						}
						break;
					}
					case "steer": {
						await this.#session.steer(control.text);
						output = `Steered the running task: ${control.text}`;
						break;
					}
					case "follow_up": {
						await this.#session.followUp(control.text);
						output = `Queued follow-up after current task: ${control.text}`;
						break;
					}
					case "status": {
						output = this.#formatLiveState();
						break;
					}
				}
			} catch (cause) {
				output = `Control action failed: ${toError(cause).message}`;
			}
			this.#pushLiveState();
			// The result belongs to the call that asked; a route switch ending that call drops it.
			this.#queueSends(() => (askedOn === this.#mediaGeneration ? [buildControlResult(callId, output)] : []));
		})();
	}

	/** Records the exact prefix of an assistant utterance heard before barge-in. */
	#handleTurnInterrupted(event: Extract<LiveServerEvent, { type: "turn.interrupted" }>): void {
		this.#assistantActivity.turnEnded();
		const heard = event.heard_text.trim();
		// The caller talked over the voice: new input, whatever the transcript later shows.
		this.#userInputs += 1;
		if (heard) {
			this.#storeTranscript("assistant", heard, true);
			this.#recordTurn("assistant", `${heard} [interrupted]`);
		}
	}

	/** Formats a compact replaceable live-state snapshot for custom voice endpoints. */
	#formatLiveState(): string {
		const parts: string[] = [];
		parts.push(`agent: ${this.#session.isStreaming ? "running" : "idle"}`);
		if (this.#pendingDelegations.length > 0) {
			parts.push(`pending_requests: ${this.#pendingDelegations.length}`);
		}
		if (this.#activeTools.size > 0) {
			const running = [...this.#activeTools.values()].map(t => (t.intent ? `${t.name}(${t.intent})` : t.name));
			parts.push(`running_tools: ${running.join(", ")}`);
		}
		if (this.#recentTools.length > 0) {
			parts.push(`recent_tools: ${this.#recentTools.join(" | ")}`);
		}
		return parts.join("\n");
	}

	/** Sends the replaceable live-state snapshot to a custom endpoint when the state changed. */
	#pushLiveState(): void {
		if (!this.#endpoint || this.#stopped) return;
		const state = this.#formatLiveState();
		if (state === this.#lastSentLiveState) return;
		this.#lastSentLiveState = state;
		this.#queueSend(buildSessionStateUpdate(state));
	}

	#handleDelegation(event: Extract<LiveServerEvent, { type: "delegation.created" }>): void {
		let request = "";
		for (const content of event.item.content) {
			if (content.type !== "input_text") continue;
			request += `${request ? "\n" : ""}${content.text}`;
		}
		request = request.trim();
		if (!request) return;
		const delegationId = event.item.id;
		if (this.#deduplicateDelegation(delegationId, request)) return;
		// A request steered into a busy run is answered by the run's next message, not at its end.
		const whileBusy = this.#session.isStreaming;
		const details: LiveDelegationDetails = {
			delegationId,
			conversation: this.#takeConversation(delegationId, request),
			...(whileBusy ? { whileBusy: true } : {}),
		};
		this.#session.activeVoiceCall = this.#callId;
		const record: DelegationRecord = {
			id: delegationId,
			request: request,
			userInputs: this.#userInputs,
			generation: this.#mediaGeneration,
		};
		this.#lastDelegation = record;
		this.#pendingDelegations.push({ id: delegationId, whileBusy, duplicates: [], record });
		this.#refreshAudioPhase();
		logger.info("Live delegation", {
			delegationId,
			request,
			contextTurns: details.conversation.length,
			whileBusy,
		});
		// No end-of-call message follows: the model sees the call's end before the next typed prompt,
		// derived from the transcript at LLM conversion (`convertToLlm`), so it survives a crash or switch.
		void this.#session
			.sendCustomMessage(
				{
					customType: LIVE_DELEGATION_MESSAGE_TYPE,
					content: request,
					display: true,
					attribution: "agent",
					details,
				},
				{ triggerTurn: true },
			)
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	/**
	 * Whether `request` repeats the call's latest delegation, with exactly the same text and no caller input event since
	 * (new words of a partial user transcript, a finished user turn or a barge-in, even an empty one, count as
	 * input; a partial that repeats the words already stored in the same turn does not, one that repeats a finished
	 * turn's words does): the voice model
	 * delegating one utterance twice, not a caller asking again. Every other case runs the request, since running a
	 * repeat is safe and suppressing a real request is not. A caller turn finishing late, after its own
	 * delegation, also counts as input: the repeat then runs. A duplicate starts no agent turn. While the
	 * earlier delegation is pending, the duplicate's id is folded into it and the answer goes out against the newest
	 * id the voice holds. Once the earlier one was answered, the duplicate's id is closed with a note that the
	 * answer already went out (no second readout), for {@link ANSWER_REPLAY_MS} and until an agent update arrives.
	 * An earlier delegation that ended without an answer of its own is no basis for either.
	 *
	 * Input is counted from transcript events and barge-ins, and the provider is not known to deliver a turn's input
	 * transcript before that turn's delegation. A caller repeating the same sentence whose transcript lands after
	 * the second delegation could therefore be folded. No cheap guard tells that apart from the voice model's own
	 * double delegation (both look the same at this point), so the rule stays: fold only on exact text, run otherwise.
	 */
	#deduplicateDelegation(delegationId: string, request: string): boolean {
		const earlier = this.#lastDelegation;
		// An earlier request on other media is gone with it: its ids mean nothing to the voice now.
		if (
			!earlier ||
			earlier.userInputs !== this.#userInputs ||
			earlier.request !== request ||
			earlier.generation !== this.#mediaGeneration
		) {
			return false;
		}
		const pending = this.#pendingDelegations.find(entry => entry.record === earlier);
		if (pending) {
			pending.duplicates.push(delegationId);
			logger.info("Live delegation deduplicated", { delegationId, duplicateOf: earlier.id, state: "pending" });
			return true;
		}
		// A stale answer is no basis: the repeat runs after an agent update (see `#deliverUpdate`) or this long.
		if (earlier.answer === undefined || Date.now() - (earlier.answeredAt ?? 0) > ANSWER_REPLAY_MS) return false;
		// An answer still held is retargeted to the newest id in place: sending it again would answer twice.
		let retargeted = false;
		this.#contextGate?.rewrite(held => {
			const { item } = held;
			if (
				retargeted ||
				item.kind !== "final" ||
				item.generation !== earlier.generation ||
				item.delegationId !== earlier.answerTarget ||
				item.text !== earlier.answer
			) {
				return held;
			}
			retargeted = true;
			return { item: { ...item, delegationId }, waitForQuiet: held.waitForQuiet };
		});
		if (!retargeted) {
			this.#sendContext({
				kind: "final",
				delegationId,
				text: REPEAT_ANSWERED_NOTE,
				speak: false,
				generation: earlier.generation,
				originOnly: true,
			});
		}
		earlier.answerTarget = delegationId;
		logger.info("Live delegation deduplicated", {
			delegationId,
			duplicateOf: earlier.id,
			state: retargeted ? "held" : "answered",
		});
		return true;
	}

	/**
	 * Voice turns since the previous delegation, for the coding agent to read with `request`. The request is the
	 * user's last utterance: its own turn is dropped here, or later when it finishes after the delegation.
	 */
	#takeConversation(delegationId: string, request: string): LiveTurn[] {
		const turns = this.#voiceTurns;
		this.#voiceTurns = [];
		const normalized = normalizeSpeech(request);
		const last = turns.at(-1);
		if (last?.role === "user" && normalizeSpeech(last.text) === normalized) {
			turns.pop();
			this.#awaitingRequestTurn = undefined;
		} else {
			this.#awaitingRequestTurn = { delegationId, request: normalized };
		}
		return newestTurns(turns, DELEGATION_CONTEXT_MAX_TURNS, DELEGATION_CONTEXT_MAX_CHARS);
	}

	/** Keeps and persists one finished voice turn. */
	#recordTurn(role: LiveTurn["role"], text: string): void {
		let delegationId: string | undefined;
		if (role === "user") {
			const awaiting = this.#awaitingRequestTurn;
			this.#awaitingRequestTurn = undefined;
			if (awaiting && normalizeSpeech(text) === awaiting.request) delegationId = awaiting.delegationId;
		}
		this.#callTurns.push({ role, text });
		if (this.#callTurns.length > CALL_TURNS_KEPT) this.#callTurns.splice(0, this.#callTurns.length - CALL_TURNS_KEPT);
		if (!delegationId) {
			this.#voiceTurns.push({ role, text });
			// One spare turn: a trailing request turn is dropped before the cap applies.
			const excess = this.#voiceTurns.length - (DELEGATION_CONTEXT_MAX_TURNS + 1);
			if (excess > 0) this.#voiceTurns.splice(0, excess);
		}
		logger.debug("Live transcript", { role, text, delegationId });
		this.#persist(LIVE_TRANSCRIPT_ENTRY_TYPE, delegationId ? { role, text, delegationId } : { role, text });
	}

	/**
	 * `live.provider` resolved. Offline mode reaches only the session's provider, so there `auto` is the session
	 * provider's own live service (Codex otherwise, which {@link #assertProviderAllowed} then refuses).
	 */
	async #resolveProvider(): Promise<LiveProvider> {
		const choice = cfgLiveProvider.get(this.#session.settings);
		if (choice === "auto" && cfgOffline.get(this.#session.settings)) {
			return liveProviderOf(this.#session.model?.provider) ?? "codex";
		}
		return await resolveLiveProvider(choice, this.#session.modelRegistry.authStorage);
	}

	/** The voice model the settings pick: Codex's own, or `live.model` on Stencil Cloud. */
	async #resolveVoiceModel(): Promise<LiveVoiceModel> {
		return (await this.#resolveProvider()) === "codex" ? LIVE_MODEL : cfgLiveModel.get(this.#session.settings);
	}

	/** The model the call is recorded under; a custom endpoint's as Codex's. */
	#model(): LiveVoiceModel {
		return this.#voiceModel ?? LIVE_MODEL;
	}

	/** The service running the call; undefined on a custom endpoint. */
	get #provider(): LiveProvider | undefined {
		return this.#voiceModel && LIVE_VOICE_MODELS[this.#voiceModel].provider;
	}

	/** Whether the call runs on a voice model whose audio travels over omp's own socket, not WebRTC. */
	get #socketAudio(): boolean {
		return this.#voiceModel === STENCIL_VOICE_MODEL;
	}

	/** `text` as the appends the call takes: a voice model gets it whole, since each append is billed. */
	#contextChunks(text: string): string[] {
		return this.#socketAudio ? [text] : chunkLiveContext(text);
	}

	/** Offline mode reaches only the session's provider, unless `live.endpoint` names the voice server. */
	#providerAllowed(model = this.#voiceModel): boolean {
		if (this.#endpoint || !cfgOffline.get(this.#session.settings)) return true;
		return model !== undefined && liveProviderOf(this.#session.model?.provider) === LIVE_VOICE_MODELS[model].provider;
	}

	#assertProviderAllowed(model = this.#voiceModel): void {
		if (!this.#providerAllowed(model)) {
			throw new Error(
				"Live audio in offline mode requires live.endpoint, or the session provider of the live service: openai-codex for Codex, stencil for Stencil Cloud.",
			);
		}
	}

	#handleSessionEvent(event: AgentSessionEvent): void {
		if (event.type === "model_changed") this.#assertProviderAllowed();
		if (event.type === "tool_execution_start") {
			this.#activeTools.set(event.toolCallId, { name: event.toolName, intent: event.intent });
			this.#pushLiveState();
			return;
		}
		if (event.type === "tool_execution_end") {
			const started = this.#activeTools.get(event.toolCallId);
			this.#activeTools.delete(event.toolCallId);
			const label = started?.intent ? `${event.toolName}(${started.intent})` : event.toolName;
			this.#recentTools.push(`${label}:${event.isError ? "error" : "ok"}`);
			if (this.#recentTools.length > 4) this.#recentTools.shift();
			this.#pushLiveState();
			return;
		}
		if (event.type === "agent_start") {
			this.#pushLiveState();
			return;
		}
		if (event.type === "message_end" && event.message.role === "user") {
			// Written input feeds the coming answer too, so no single peer may claim it.
			this.#clearUpdateInputs();
			this.#pendingInputs.mixed = true;
			return;
		}
		if (event.type === "message_end" && event.message.role === "custom") {
			if (event.message.customType === "irc:incoming") {
				const details = event.message.details as { from?: unknown; fromLabel?: unknown } | undefined;
				const { from, fromLabel } = details ?? {};
				if (typeof from === "string" && from) {
					this.#pendingInputs.senders.set(from, typeof fromLabel === "string" && fromLabel ? fromLabel : from);
				} else {
					this.#pendingInputs.mixed = true;
				}
			} else {
				// Jobs, service exits, output notices, skills: anything but a peer message is another source.
				this.#pendingInputs.mixed = true;
			}
			return;
		}
		if (event.type === "message_start" && event.message.role === "assistant") {
			// First: delivering an answer held for an older request clears the inputs it was fed by.
			this.#startAnswer();
			for (const [from, label] of this.#pendingInputs.senders) this.#answerInputs.senders.set(from, label);
			this.#answerInputs.mixed ||= this.#pendingInputs.mixed;
			this.#pendingInputs = { senders: new Map(), mixed: false };
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			this.#finishAnswer(event.message);
			return;
		}
		// A pause with `yielded: false` means the session goes on with the model's own work (a stop hook, a reminder,
		// a retry, a compaction continuation). It does not prove the held answer was invalidated: an unrelated notice
		// or a queued follow-up continues the run the same way. When unsure, keep the first answer: a truncated first
		// answer is spoken and the redo follows as an update; losing a valid answer is worse.
		// A run held open by background work (a subagent, an async job) pauses once the model has
		// answered; its `agent_end` may come much later, so the voice takes the answer at the pause.
		if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
			// The run's answer is delivered or there was none: its inputs must not label a later run.
			this.#answerInputs = { senders: new Map(), mixed: false };
			this.#activeTools.clear();
			this.#pushLiveState();
			this.#deliverAtEnd(event.messages);
			this.#noteActivity();
		}
	}

	/** An assistant message starts: it answers the newest pending delegation. */
	#startAnswer(): void {
		const newest = this.#pendingDelegations.at(-1);
		const candidate = this.#candidate;
		// The run moved on to a newer request (or one on newer media), so the answer held for an older one is final.
		if (
			candidate &&
			newest !== undefined &&
			(newest.id !== candidate.delegationId || newest.record.generation !== candidate.generation)
		) {
			this.#candidate = undefined;
			this.#deliverCandidate(candidate, "early");
		}
		this.#answering = newest?.id;
	}

	#finishAnswer(message: AssistantMessage): void {
		const answering = this.#answering;
		this.#answering = undefined;
		const pending = this.#pendingDelegations.find(entry => entry.id === answering);
		const text = this.#extractAssistantText(message).trim();
		if (!text) return;
		const key = answerKey(message, text);
		// An open tool preview makes the loop force its resolution after a text-only stop, with no pause or
		// input in between, so such text is progress. If the loop gives up first, the end of the run still
		// delivers it from the snapshot, so it is not lost.
		const continues = isProgress(message) || this.#session.peekPendingInvoker() !== undefined;
		if (!pending) {
			// Nothing pending claims it: background work reporting back, or a prompt typed during the call.
			// Tradeoff: partial text of a failed attempt is still told, since the loop may keep it and
			// continue it (a stalled stream) and nothing awaits an answer that a retry would replace.
			// A cancelled message is partial speech, never news.
			if (!continues && message.stopReason !== "aborted") {
				// After a route switch the held answer has no pending entry but still goes first, at the run's end.
				if (this.#candidate) this.#candidate.later.push({ text, key, source: this.#takeUpdateSource() });
				else this.#deliverUpdate(text, key);
			}
			return;
		}
		// A failed attempt is retried by the loop without a pause. With a request waiting, its text is
		// dropped (a discarded protocol attempt must not become the answer); a kept partial text of a
		// stalled stream is lost with it, as it was before this change.
		if (isFailed(message)) return;
		// A paused turn that only narrates (no tool call comes with it) is commentary, not the busy run's reply.
		const textOnlyPause =
			message.stopDetails?.type === "pause_turn" && !message.content.some(part => part.type === "toolCall");
		if (pending.whileBusy && !textOnlyPause) {
			// The busy run's first words after the request are its reply; the backend writes it to be spoken now.
			// A reply alongside tool calls counts, so the fast path stays.
			this.#candidate = undefined;
			this.#deliverFinal(pending.id, text, key, "early");
			return;
		}
		if (continues) {
			logger.debug("Live delegation progress", { delegationId: pending.id, chars: text.length });
			this.#sendContext({
				kind: "progress",
				delegationId: pending.id,
				text,
				generation: pending.record.generation,
			});
			return;
		}
		if (this.#pendingDelegations.at(-1) !== pending) {
			// Newer requests arrived while this streamed; the run continues for them, so answer this one now.
			const earlier = this.#candidate;
			this.#candidate = undefined;
			if (earlier?.delegationId === pending.id) {
				// The answer's delivery retires its inputs; this message's own were taken first.
				const source = this.#takeUpdateSource();
				this.#deliverCandidate(earlier, "early");
				this.#deliverUpdate(text, key, source);
			} else {
				this.#deliverFinal(pending.id, text, key, "early");
			}
			return;
		}
		const held = this.#candidate;
		if (held?.delegationId === pending.id) {
			// The label is taken now: the run's end clears the inputs long before this update goes out.
			held.later.push({ text, key, source: this.#takeUpdateSource() });
			return;
		}
		// The answer to the request itself: the inputs behind it label nothing that follows.
		this.#answerInputs = { senders: new Map(), mixed: false };
		this.#candidate = { delegationId: pending.id, text, key, generation: pending.record.generation, later: [] };
	}

	/** Tells the voice an answer no request awaits, for it to relay at the next natural pause. */
	#deliverUpdate(text: string, key: string, source?: string): void {
		if (this.#deliveredAnswers.has(key)) return;
		this.#deliveredAnswers.add(key);
		// News after an answer makes that answer stale: a repeat of the request is no longer closed from it.
		if (this.#lastDelegation) this.#lastDelegation.answer = undefined;
		this.#sendContext({ kind: "update", text, source: source ?? this.#takeUpdateSource() });
		logger.info("Live update delivered", { chars: text.length });
	}

	/** Label of the one agent that alone fed the answer being produced, else ""; the inputs are consumed. */
	#takeUpdateSource(): string {
		const { senders, mixed } = this.#answerInputs;
		const source = !mixed && senders.size === 1 ? [...senders.values()][0]! : "";
		this.#answerInputs = { senders: new Map(), mixed: false };
		return source;
	}

	/** The answer first, then the run's later messages as updates in arrival order. */
	#deliverCandidate(candidate: HeldAnswer, timing: "early" | "end"): void {
		this.#deliverFinal(candidate.delegationId, candidate.text, candidate.key, timing, candidate.generation);
		for (const { text, key, source } of candidate.later) this.#deliverUpdate(text, key, source);
	}

	#deliverAtEnd(messages: readonly AgentMessage[]): void {
		const candidate = this.#candidate;
		this.#candidate = undefined;
		if (candidate) {
			this.#deliverCandidate(candidate, "end");
			// A candidate held across a route switch is for the old media; the request pending now still awaits its
			// own. The candidate and its later replies cover the run's messages, so the scan below would only retire it.
			return;
		}
		const newest = this.#pendingDelegations.at(-1)?.id;
		if (newest === undefined) return;
		// No answer streamed for a pending request (a resumed run): the run's last visible answer goes to the newest.
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message?.role !== "assistant") continue;
			const text = this.#extractAssistantText(message).trim();
			if (!text) continue;
			const key = answerKey(message, text);
			if (!this.#deliveredAnswers.has(key) && !isProgress(message) && !isFailed(message)) {
				this.#deliverFinal(newest, text, key, "end");
				return;
			}
			break;
		}
		this.#retireThrough(newest);
	}

	#deliverFinal(delegationId: string, text: string, key: string, timing: "early" | "end", generation?: number): void {
		// An answer held across a route switch must not find a request that reuses its id on the new media.
		const owner = this.#pendingDelegations.find(
			entry => entry.id === delegationId && (generation === undefined || entry.record.generation === generation),
		);
		// The voice's newest id for the request: a duplicate folded into it, else the request's own.
		const target = owner?.duplicates.at(-1) ?? delegationId;
		if (!this.#deliveredAnswers.has(key)) {
			this.#deliveredAnswers.add(key);
			// Only the owner's own answer is replayable: older requests it retires got none of their own.
			if (owner) {
				owner.record.answer = text;
				owner.record.answeredAt = Date.now();
				owner.record.answerTarget = target;
			}
			this.#sendFinal(target, text, owner?.record.generation ?? generation ?? this.#mediaGeneration);
			logger.info("Live delegation answered", { delegationId: target, chars: text.length, timing });
		}
		if (owner || generation === undefined) this.#retireThrough(delegationId);
	}

	/** Hands a final answer for `delegationId` to the voice, through the hold. */
	#sendFinal(delegationId: string, text: string, generation: number): void {
		// Custom endpoints with a direct-TTS fast path speak the agent's already-spoken-prose
		// reply immediately without a second LLM round-trip; Codex keeps its chunked context append.
		const speak = this.#endpoint !== undefined && text.length <= 600 && !text.includes("```");
		this.#sendContext({ kind: "final", delegationId, text, speak, generation });
	}

	/** Forgets who fed the unfinished answer, but not that something did: the answer stays unattributable. */
	#callerSpoke(): void {
		const { senders: pending, mixed: pendingMixed } = this.#pendingInputs;
		const { senders: answering, mixed: answeringMixed } = this.#answerInputs;
		const hadInputs = pending.size > 0 || pendingMixed || answering.size > 0 || answeringMixed;
		this.#clearUpdateInputs();
		this.#pendingInputs.mixed = hadInputs;
	}

	#clearUpdateInputs(): void {
		this.#pendingInputs = { senders: new Map(), mixed: false };
		this.#answerInputs = { senders: new Map(), mixed: false };
	}

	/** Retires `delegationId` and every older pending delegation: the newest answer covers them. */
	#retireThrough(delegationId: string): void {
		this.#answerInputs = { senders: new Map(), mixed: false };
		const index = this.#pendingDelegations.findIndex(entry => entry.id === delegationId);
		this.#pendingDelegations.splice(0, index + 1);
		this.#refreshAudioPhase();
	}

	/** Merges a streamed transcript delta into the role's transcript. */
	#addTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		let next: string;
		if (!current) {
			this.#startTranscriptTurn(role);
			next = text;
		} else if (wasFinal) {
			if (text === current || current.endsWith(text)) {
				// A late repeat of the finished turn or a new turn with the same short words (a bare "yes"): nothing
				// tells them apart here, and counting only makes a repeated delegation run, which is safe. The gate
				// is not opened, since a late repeat would hold context for nothing.
				if (role === "user") this.#userInputs += 1;
				return;
			}
			this.#startTranscriptTurn(role);
			next = text;
		} else if (text.startsWith(current)) {
			next = text;
		} else if (current.endsWith(text)) {
			next = current;
		} else {
			next = current + text;
		}
		this.#storeTranscript(role, next, false);
	}

	#finishTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		if (!current) {
			this.#startTranscriptTurn(role);
		} else if (wasFinal) {
			if (text === current) return;
			this.#startTranscriptTurn(role);
		}
		const next = !wasFinal && current.startsWith(text) && current.length > text.length ? current : text;
		this.#storeTranscript(role, next, true);
		const finished = next.trim();
		if (finished) this.#recordTurn(role, finished);
	}

	#startTranscriptTurn(role: LiveTranscript["role"]): void {
		if (role === "user") {
			this.#userTranscriptTurn += 1;
		} else {
			this.#assistantTranscriptTurn += 1;
		}
	}

	#storeTranscript(role: LiveTranscript["role"], text: string, final: boolean): void {
		const normalized = text.trim();
		if (!normalized) return;
		const turn = role === "user" ? this.#userTranscriptTurn : this.#assistantTranscriptTurn;
		if (role === "user") {
			// New words of the caller, from any provider event that stores a partial transcript: the user's turn is
			// open, so context for the voice is held, and the input counts for the duplicate check. A partial that
			// repeats the stored words of the same turn is neither; the same words in a new turn (a different
			// `#userTranscriptTurn`) are new speech.
			if (!final) {
				if (this.#userTranscriptFinal || this.#userTranscript !== normalized || turn !== this.#userSpeechTurn) {
					this.#userInputs += 1;
					this.#contextGate?.speaking();
				}
				this.#userSpeechTurn = turn;
			}
			this.#userTranscript = normalized;
			this.#userTranscriptFinal = final;
		} else {
			// A caller-owned peer's audio is invisible here, so its assistant transcript fragments, from any provider
			// event that stores a partial one, are the only sign the voice is speaking: updates wait for it.
			if (!final && this.#sdpOffer !== undefined) this.#assistantActivity.speaking();
			this.#assistantTranscript = normalized;
			this.#assistantTranscriptFinal = final;
		}
		if (
			this.#lastTranscript?.role === role &&
			this.#lastTranscript.turn === turn &&
			this.#lastTranscript.text === normalized &&
			this.#lastTranscript.final === final
		) {
			return;
		}
		this.#emitTranscript({ role, turn, text: normalized, final });
	}

	/**
	 * Context for the voice (results, progress, updates); held in arrival order while the user speaks.
	 * Updates also wait for the voice's own speech to end.
	 */
	#sendContext(held: HeldContext): void {
		let item = held;
		if (item.kind !== "update" && item.generation !== this.#mediaGeneration) {
			// The media this request belonged to is gone: its progress is dropped, its reply becomes an update.
			if (endsWithMedia(item)) return;
			item = { kind: "update", text: item.text, source: "" };
		}
		if (this.#contextGate) this.#contextGate.submit(item, { waitForQuiet: item.kind === "update" });
		else this.#dispatchContext(item);
	}

	/**
	 * Puts one context item on the send chain in its logical form. The wire messages are made when the chain
	 * reaches it: after a switch ahead of it, so a refused switch leaves its ids valid and an accepted one has
	 * already ended their media, and for the model and transport that really receive them.
	 */
	#dispatchContext(item: HeldContext): void {
		// Whether the switch is accepted is not known yet, and a final sent now would skip the hold after it.
		if (item.kind === "final" && this.#switchesInFlight > 0) {
			this.#finalsHeldForSwitch.push(item);
			return;
		}
		this.#queueSends(() => this.#contextMessages(item));
	}

	/** The wire messages of one context item for the current media; empty when its media is gone and it is dropped. */
	#contextMessages(held: HeldContext): LiveClientMessage[] {
		let item = held;
		if (item.kind !== "update" && item.generation !== this.#mediaGeneration) {
			if (endsWithMedia(item)) return [];
			item = { kind: "update", text: item.text, source: "" };
		}
		switch (item.kind) {
			case "progress":
				return this.#contextChunks(item.text).map(chunk =>
					buildDelegationContextAppend(item.delegationId, chunk, "commentary"),
				);
			case "final":
				if (item.speak) return [buildResponseSpeak(item.text, item.delegationId)];
				return this.#contextChunks(prompt.render(agentFinalMessageTemplate, { message: item.text })).map(chunk =>
					buildDelegationContextAppend(item.delegationId, chunk),
				);
			case "update":
				return this.#contextChunks(
					prompt.render(agentUpdateTemplate, { message: item.text, source: item.source }),
				).map(chunk => buildSessionContextAppend(chunk, "speakable"));
		}
	}

	/** Sends `message` on the current call; while its media connects, at the start or for a switch, it waits. */
	#queueSend(message: LiveClientMessage): void {
		this.#queueSends(() => [message]);
	}

	/** Sends what `make` returns when the chain reaches it, in order, on the call then current. */
	#queueSends(make: () => LiveClientMessage[]): void {
		if (this.#stopped) return;
		this.#sendChain = this.#sendChain
			.then(async () => {
				const transport = this.#transport;
				if (!transport || this.#stopped) return;
				this.#assertProviderAllowed();
				for (const message of make()) await transport.send(message);
			})
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	/**
	 * Starts the idle stop once the call connects. Only a call whose audio omp hosts or relays counts down: a
	 * caller-owned peer's playback is invisible here, so ending it could cut off a reply. A changed
	 * `live.idleStopMinutes` restarts the countdown with the new value; `0` turns it off.
	 */
	#startIdleStop(): void {
		// A callback during startup may already have stopped the call, leaving nothing to unsubscribe this.
		if (this.#stopped || this.#sdpOffer !== undefined) return;
		const settings = this.#session.settings;
		this.#idleMinutes = cfgLiveIdleStopMinutes.get(settings);
		this.#unlistenIdleStop = cfgLiveIdleStopMinutes.listen(settings, minutes =>
			this.#guardEvent(() => {
				this.#idleMinutes = minutes;
				this.#clearIdleTimer();
				this.#noteActivity();
			}),
		);
		this.#noteActivity();
	}

	/**
	 * Records a sign of use: the call stays up at least one idle period from now. Cheap enough for every audio
	 * delta: the timer is re-armed only when it would wake after the new deadline.
	 */
	#noteActivity(): void {
		if (this.#stopped || !(this.#idleMinutes > 0)) return;
		const now = performance.now();
		this.#lastActivityAt = now;
		this.#idleDeferred = false;
		const deadline = now + this.#idleMinutes * 60_000;
		if (this.#idleWakeAt > deadline) this.#armIdleTimer(deadline);
	}

	/** Wakes at `at` (`performance.now()` time), in steps `setTimeout` can hold. */
	#armIdleTimer(at: number): void {
		clearTimeout(this.#idleTimer);
		this.#idleWakeAt = at;
		const delay = Math.min(Math.max(0, at - performance.now()), MAX_TIMER_DELAY_MS);
		this.#idleTimer = setTimeout(() => this.#guardEvent(() => this.#idleWake()), delay);
		this.#idleTimer.unref?.();
	}

	#clearIdleTimer(): void {
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		this.#idleWakeAt = Number.POSITIVE_INFINITY;
	}

	/** The idle timer woke: wait on, or end the call unless audio, agent work or speech holds it. */
	#idleWake(): void {
		this.#idleTimer = undefined;
		this.#idleWakeAt = Number.POSITIVE_INFINITY;
		const now = performance.now();
		const period = this.#idleMinutes * 60_000;
		const deadline = this.#lastActivityAt + period;
		// Activity since arming, a step that woke early, or one of several past `setTimeout`'s limit.
		if (now < deadline) {
			this.#armIdleTimer(deadline);
			return;
		}
		// Playback and a switch always end with a sign of use, which re-arms the timer.
		if (this.#outputActivity.active || this.#reconnecting) return;
		// When the call would end: one period after the last sign of use, or later while agent work holds it.
		let endsAt = deadline;
		if (
			this.#pendingDelegations.length > 0 ||
			// `isRunActive` covers a run paused on a background job or subagent, which `isStreaming` does not.
			this.#session.isStreaming ||
			this.#session.isRunActive
		) {
			// The run's end is a sign of use; a run that never ends holds the call only so long.
			endsAt = this.#lastActivityAt + IDLE_WORK_HOLD_PERIODS * period;
			if (now < endsAt) {
				this.#armIdleTimer(endsAt);
				return;
			}
		}
		// Words heard now may not be transcribed yet, whichever hold ran out; their transcript is a sign of use.
		// Noise that never becomes one holds the call only for the grace.
		if (this.#inputActivity.active && now < endsAt + IDLE_SPEECH_GRACE_MS) {
			this.#armIdleTimer(now + OUTPUT_RELEASE_MS);
			return;
		}
		// Held context would be dropped with the call: deliver it now. The first time in an idle period the call
		// then waits briefly for the voice's reaction, which is a sign of use; the stop is deferred once only, so
		// context arriving later cannot keep an idle call up.
		// An answer candidate held until its run ends (a run that never ends) is not delivered here: it goes out
		// with the run's end or the next request's reply. Such a run is dropped with the call, an accepted
		// tradeoff, since a call with a run that still works is not idle in practice.
		const flushed = this.#contextGate?.holding === true;
		if (flushed) {
			this.#contextGate?.flush();
			if (!this.#idleDeferred) {
				this.#idleDeferred = true;
				this.#armIdleTimer(now + USER_TURN_HOLD_MS);
				return;
			}
		}
		if (!flushed) {
			this.#idleStop();
			return;
		}
		// A stop discards queued sends, so the flushed context goes out first. A sign of use meanwhile cancels the stop.
		const quietSince = this.#lastActivityAt;
		void this.#sendChain.then(() =>
			this.#guardEvent(() => {
				if (!this.#stopped && this.#lastActivityAt === quietSince) this.#idleStop();
			}),
		);
	}

	#idleStop(): void {
		this.#endedIdleAfterMinutes = this.#idleMinutes;
		logger.info("Live call idle; ending it", { minutes: this.#idleMinutes });
		void this.stop();
	}

	#refreshAudioPhase(): void {
		if (this.#stopped) return;
		if (this.#muted) {
			this.#emitPhase("muted");
		} else if (this.#reconnecting) {
			this.#emitPhase("connecting");
		} else if (this.#pendingDelegations.length > 0) {
			this.#emitPhase("working");
		} else if (this.#outputActivity.active) {
			this.#emitPhase("speaking");
		} else {
			this.#emitPhase("listening");
		}
	}

	#emitPhase(phase: LivePhase, force = false): void {
		if (!force && this.#phase === phase) return;
		this.#phase = phase;
		try {
			this.#callbacks.onPhase(phase);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#emitPhaseSafely(phase: LivePhase): void {
		this.#phase = phase;
		try {
			this.#callbacks.onPhase(phase);
		} catch {
			// Terminal callback is the final error boundary for UI failures.
		}
	}

	#emitLevels(): void {
		if (this.#inputLevel === this.#emittedInputLevel && this.#outputLevel === this.#emittedOutputLevel) return;
		const input = this.#inputLevel;
		const output = this.#outputLevel;
		try {
			this.#callbacks.onLevels(input, output);
			this.#emittedInputLevel = input;
			this.#emittedOutputLevel = output;
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#emitTranscript(transcript: LiveTranscript | undefined): void {
		this.#lastTranscript = transcript;
		try {
			this.#callbacks.onTranscript(transcript);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#reportFailure(error: Error): void {
		if (this.#terminalEmitted) return;
		this.#failure = error;
		this.#emitPhaseSafely("error");
		this.#emitTerminal(error);
		void this.stop();
	}

	#emitTerminal(error?: Error): void {
		if (this.#terminalEmitted) return;
		this.#terminalEmitted = true;
		try {
			this.#callbacks.onTerminal(error);
		} catch {
			// Nothing remains above the terminal callback to receive its error.
		}
	}
}
