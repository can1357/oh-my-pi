import * as os from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, MAX_TIMER_DELAY_MS, prompt, toError } from "@oh-my-pi/pi-utils";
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
import { OUTPUT_RELEASE_MS, OutputActivity } from "./output-activity";
import { listHostAudioDevices } from "./devices";
import { type RemoteAudioEndpoints, remoteAudioEndpoints } from "./remote-audio";
import { defaultLiveRoute, describeLiveRoute, type HostAudioDevices, type LiveRoute } from "./routes";
import { STENCIL_LIVE_MODEL } from "./public-protocol";
import { cfgLiveIdleStopMinutes, cfgLiveProvider, liveAudioProcessing, liveHostDeviceChoice } from "./settings";
import {
	type LiveEndpoint,
	type LiveProvider,
	LiveTransport,
	liveProviderOf,
	resolveLiveEndpoint,
	resolveLiveProvider,
} from "./transport";
import { estimateCodexLiveVoiceCost } from "./usage-cost";
import type { LivePhase } from "../modes/view-model/apps/live-visualizer";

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

/** Comparable form of spoken text: case, punctuation, and spacing differ between transcript and request. */
function normalizeSpeech(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/** Shortens `text` to `max` characters, keeping its start and end. */
function clipText(text: string, max: number): string {
	if (text.length <= max) return text;
	const half = Math.floor((max - 3) / 2);
	return `${text.slice(0, half)} … ${text.slice(text.length - half)}`;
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

	#transport: LiveTransport | undefined;
	/** The custom server set by `live.endpoint`, resolved at start; unset uses {@link #provider}. */
	#endpoint: LiveEndpoint | undefined;
	/** The service running the call without a custom endpoint (`live.provider`), resolved at start. */
	#provider: LiveProvider | undefined;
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
	/** A route switch is reconnecting the media. */
	#switchingRoute = false;
	/** Rendered live instructions, shared by every Codex call of this session. */
	#instructions = "";
	/** The session's conversation before the call, seeding each of its Codex calls. */
	#priorHistory: LiveTurn[] = [];
	/** This call's finished voice turns, seeding a route switch's new Codex call. */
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
	readonly #pendingDelegations: { id: string; whileBusy: boolean }[] = [];
	/** Pending delegation the streaming assistant message answers, snapshotted at its start. */
	#answering: string | undefined;
	/** Answer held for delivery when the run ends or pauses, unless a newer delegation retires it sooner. */
	#candidate: { delegationId: string; text: string; key: string } | undefined;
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
	#assistantTranscriptTurn = 0;
	#lastTranscript: LiveTranscript | undefined;
	/** Ends a quiet call after `live.idleStopMinutes`; each sign of use restarts it. */
	#idleTimer: NodeJS.Timeout | undefined;
	/** Stops following changes to `live.idleStopMinutes`. */
	#unlistenIdleStop: (() => void) | undefined;
	/** Minutes of quiet after which {@link #idleTimer} ended the call. */
	#endedIdleAfterMinutes: number | undefined;
	/** `performance.now()` time the running countdown ends at. */
	#idleDeadline = 0;
	/** `live.idleStopMinutes` the running countdown was armed with. */
	#idleMinutes = 0;
	/**
	 * The microphone hearing speech (same debounce as the speaker), so a countdown running out does not
	 * cut off words that are not transcribed yet.
	 */
	readonly #inputActivity = new OutputActivity(() => {});
	readonly #outputActivity = new OutputActivity(() =>
		this.#guardEvent(() => {
			if (this.#pendingDelegations.length === 0) this.#refreshAudioPhase();
			this.#restartIdleTimer();
		}),
	);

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
			if (!this.#endpoint) this.#provider = await this.#resolveProvider();
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while starting.");
			}
			this.#assertProviderAllowed();
			this.#unsubscribeSession = this.#session.subscribe(event =>
				this.#guardEvent(() => this.#handleSessionEvent(event)),
			);
			this.#instructions = prompt.render(this.#instructionsTemplate, currentUser());
			this.#priorHistory = this.#sessionHistory();
			const route =
				this.#sdpOffer === undefined
					? (this.#requestedRoute ??
						defaultLiveRoute(
							this.#remoteAudio.state(),
							this.#hostDevices(),
							liveHostDeviceChoice(this.#session.settings),
						))
					: undefined;
			await this.#connectMedia(route, buildLiveInitialItems(this.#priorHistory));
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
			// A changed `live.idleStopMinutes` restarts the countdown with the new value; `0` cancels it. A
			// callback above may already have stopped the call, which then has nothing left to unsubscribe it,
			// and a caller-owned peer never counts down (see #restartIdleTimer).
			if (!this.#stopped && this.#sdpOffer === undefined) {
				this.#unlistenIdleStop = cfgLiveIdleStopMinutes.listen(this.#session.settings, () =>
					this.#guardEvent(() => this.#restartIdleTimer()),
				);
			}
			this.#restartIdleTimer();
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
		this.#restartIdleTimer();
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
	 * Moves the call's microphone and speaker to `route`. The media reconnects as a new Codex call
	 * seeded with the session's earlier conversation and this call's voice turns; requests still
	 * pending on the old call are retired, their answers reaching the voice as updates.
	 */
	switchRoute(route: LiveRoute): Promise<void> {
		return this.#switchRoute(route, "switch");
	}

	async #switchRoute(route: LiveRoute, reason: "switch" | "fallback"): Promise<void> {
		if (this.#stopped) return;
		if (!this.#started || this.#sdpOffer !== undefined) {
			throw new Error("This live call's audio cannot move: its peer belongs to the caller");
		}
		// Sends already queued go out on the old call first; ones queued meanwhile wait for the new one.
		const previous = this.#sendChain;
		const switching = (async () => {
			await previous;
			if (this.#stopped) return;
			this.#switchingRoute = true;
			this.#refreshAudioPhase();
			const retired = this.#pendingDelegations.splice(0).map(entry => entry.id);
			this.#answering = undefined;
			this.#candidate = undefined;
			logger.info("Live route switching", {
				from: this.#route ? describeLiveRoute(this.#route) : undefined,
				to: describeLiveRoute(route),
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
			await this.#connectMedia(route, buildLiveInitialItems(turns));
			this.#recordRoute(route, reason);
		})();
		this.#sendChain = switching.catch(() => {});
		try {
			await switching;
		} catch (cause) {
			const error = toError(cause);
			if (!this.#stopped) this.#reportFailure(error);
			throw error;
		} finally {
			this.#switchingRoute = false;
			this.#refreshAudioPhase();
			this.#restartIdleTimer();
		}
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
		const transport = new LiveTransport({
			authStorage: this.#session.modelRegistry.authStorage,
			endpoint: this.#endpoint,
			provider: this.#provider,
			sessionId: this.#session.sessionId,
			instructions: this.#instructions,
			voice: this.#voice,
			initialItems,
			sdpOffer,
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
		});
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
		void this.#switchRoute({ kind: "host", ...liveHostDeviceChoice(this.#session.settings) }, "fallback").catch(
			() => {},
		);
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
		if (this.#phase === "connecting" || this.#switchingRoute || !this.#providerAllowed()) {
			this.#transportAbort.abort();
		}
		this.#outputActivity.dispose();
		this.#inputActivity.dispose();
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		this.#unlistenIdleStop?.();
		this.#unlistenIdleStop = undefined;
		this.#unsubscribeSession?.();
		this.#unsubscribeSession = undefined;
		await this.#sendChain;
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
		if (isCallActivity(event)) this.#restartIdleTimer();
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
		void (async () => {
			let output: string;
			try {
				switch (control.action) {
					case "abort": {
						if (this.#session.isStreaming) {
							await this.#session.abort();
							this.#activeTools.clear();
							this.#pendingDelegations.length = 0;
							this.#candidate = undefined;
							this.#answering = undefined;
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
			this.#queueSend(buildControlResult(callId, output));
		})();
	}

	/** Records the exact prefix of an assistant utterance heard before barge-in. */
	#handleTurnInterrupted(event: Extract<LiveServerEvent, { type: "turn.interrupted" }>): void {
		const heard = event.heard_text.trim();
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

	/** Sends the replaceable live-state snapshot when connected to a custom endpoint and state changed. */
	#pushLiveState(): void {
		if (!this.#endpoint || !this.#transport || this.#stopped) return;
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
		// A request steered into a busy run is answered by the run's next message, not at its end.
		const whileBusy = this.#session.isStreaming;
		const details: LiveDelegationDetails = {
			delegationId,
			conversation: this.#takeConversation(delegationId, request),
			...(whileBusy ? { whileBusy: true } : {}),
		};
		this.#session.activeVoiceCall = this.#callId;
		this.#pendingDelegations.push({ id: delegationId, whileBusy });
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

	/** The model the call runs: Stencil Cloud names OpenAI's; Codex and custom endpoints are recorded as Codex's. */
	#model(): string {
		return this.#provider === "stencil" ? STENCIL_LIVE_MODEL : LIVE_MODEL;
	}

	/** Offline mode reaches only the session's provider, unless `live.endpoint` names the voice server. */
	#providerAllowed(): boolean {
		if (this.#endpoint || !cfgOffline.get(this.#session.settings)) return true;
		return this.#provider !== undefined && liveProviderOf(this.#session.model?.provider) === this.#provider;
	}

	#assertProviderAllowed(): void {
		if (!this.#providerAllowed()) {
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
		if (event.type === "message_start" && event.message.role === "assistant") {
			this.#startAnswer();
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			this.#finishAnswer(event.message);
			return;
		}
		// A run held open by background work (a subagent, an async job) pauses once the model has
		// answered; its `agent_end` may come much later, so the voice takes the answer at the pause.
		if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
			this.#activeTools.clear();
			this.#pushLiveState();
			this.#deliverAtEnd(event.messages);
			this.#restartIdleTimer();
		}
	}

	/** An assistant message starts: it answers the newest pending delegation. */
	#startAnswer(): void {
		const newest = this.#pendingDelegations.at(-1)?.id;
		const candidate = this.#candidate;
		// The run moved on to a newer request, so the answer held for an older one is final.
		if (candidate && newest !== undefined && newest !== candidate.delegationId) {
			this.#candidate = undefined;
			this.#deliverFinal(candidate.delegationId, candidate.text, candidate.key, "early");
		}
		this.#answering = newest;
	}

	#finishAnswer(message: AssistantMessage): void {
		const answering = this.#answering;
		this.#answering = undefined;
		const pending = this.#pendingDelegations.find(entry => entry.id === answering);
		const text = this.#extractAssistantText(message).trim();
		if (!text) return;
		const key = answerKey(message, text);
		if (!pending) {
			// Nothing pending claims it: background work reporting back, or a prompt typed during the call.
			if (message.stopReason !== "toolUse") this.#deliverUpdate(text, key);
			return;
		}
		if (pending.whileBusy) {
			// The busy run's first words after the request are its reply; the backend writes it to be spoken now.
			this.#candidate = undefined;
			this.#deliverFinal(pending.id, text, key, "early");
			return;
		}
		if (message.stopReason === "toolUse") {
			logger.debug("Live delegation progress", { delegationId: pending.id, chars: text.length });
			for (const chunk of chunkLiveContext(text)) {
				this.#queueSend(buildDelegationContextAppend(pending.id, chunk, "commentary"));
			}
			return;
		}
		if (this.#pendingDelegations.at(-1) !== pending) {
			// Newer requests arrived while this streamed; the run continues for them, so answer this one now.
			this.#candidate = undefined;
			this.#deliverFinal(pending.id, text, key, "early");
			return;
		}
		this.#candidate = { delegationId: pending.id, text, key };
	}

	/** Tells the voice an answer no request awaits, for it to relay at the next natural pause. */
	#deliverUpdate(text: string, key: string): void {
		if (this.#deliveredAnswers.has(key)) return;
		this.#deliveredAnswers.add(key);
		const update = prompt.render(agentUpdateTemplate, { message: text });
		for (const chunk of chunkLiveContext(update)) {
			this.#queueSend(buildSessionContextAppend(chunk, "speakable"));
		}
		logger.info("Live update delivered", { chars: text.length });
	}

	#deliverAtEnd(messages: readonly AgentMessage[]): void {
		const newest = this.#pendingDelegations.at(-1)?.id;
		if (newest === undefined) return;
		const candidate = this.#candidate;
		this.#candidate = undefined;
		if (candidate) {
			this.#deliverFinal(candidate.delegationId, candidate.text, candidate.key, "end");
			return;
		}
		// No answer streamed for a pending request (a resumed run): the run's last visible answer goes to the newest.
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message?.role !== "assistant") continue;
			const text = this.#extractAssistantText(message).trim();
			if (!text) continue;
			const key = answerKey(message, text);
			if (!this.#deliveredAnswers.has(key)) {
				this.#deliverFinal(newest, text, key, "end");
				return;
			}
			break;
		}
		this.#retireThrough(newest);
	}

	#deliverFinal(delegationId: string, text: string, key: string, timing: "early" | "end"): void {
		if (!this.#deliveredAnswers.has(key)) {
			this.#deliveredAnswers.add(key);
			// Custom endpoints with a direct-TTS fast path speak the agent's already-spoken-prose
			// reply immediately without a second LLM round-trip; Codex keeps its chunked context append.
			if (this.#endpoint && text.length <= 600 && !text.includes("```")) {
				this.#queueSend(buildResponseSpeak(text, delegationId));
			} else {
				const finalContext = prompt.render(agentFinalMessageTemplate, { message: text });
				for (const chunk of chunkLiveContext(finalContext)) {
					this.#queueSend(buildDelegationContextAppend(delegationId, chunk));
				}
			}
			logger.info("Live delegation answered", { delegationId, chars: text.length, timing });
		}
		this.#retireThrough(delegationId);
	}

	/** Retires `delegationId` and every older pending delegation: the newest answer covers them. */
	#retireThrough(delegationId: string): void {
		const index = this.#pendingDelegations.findIndex(entry => entry.id === delegationId);
		this.#pendingDelegations.splice(0, index + 1);
		this.#refreshAudioPhase();
	}

	#addTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		let next: string;
		if (!current) {
			this.#startTranscriptTurn(role);
			next = text;
		} else if (wasFinal) {
			if (text === current || current.endsWith(text)) return;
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
			this.#userTranscript = normalized;
			this.#userTranscriptFinal = final;
		} else {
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

	/** Sends `message` on the current call; during a route switch it waits for the new one. */
	#queueSend(message: LiveClientMessage): void {
		if (this.#stopped || (!this.#transport && !this.#switchingRoute)) return;
		this.#sendChain = this.#sendChain
			.then(async () => {
				const transport = this.#transport;
				if (!transport || this.#stopped) return;
				this.#assertProviderAllowed();
				await transport.send(message);
			})
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	/**
	 * Restarts the idle countdown after a sign of use; `live.idleStopMinutes` of `0` turns it off. Only a
	 * connected call whose audio omp hosts or relays counts down: a caller-owned peer's playback is
	 * invisible here, so ending it could cut off a reply.
	 */
	#restartIdleTimer(): void {
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		// A mute or an agent run ending while the call connects must not start it either.
		if (this.#stopped || !this.#callRecorded || this.#sdpOffer !== undefined) return;
		const minutes = cfgLiveIdleStopMinutes.get(this.#session.settings);
		if (!(minutes > 0)) return;
		this.#idleMinutes = minutes;
		this.#armIdleTimer(performance.now() + minutes * 60_000);
	}

	/** Waits for `deadline` (`performance.now()` time) in steps `setTimeout` can hold, then checks for idleness. */
	#armIdleTimer(deadline: number): void {
		this.#idleDeadline = deadline;
		const remaining = Math.max(0, deadline - performance.now());
		this.#idleTimer = setTimeout(
			() => this.#guardEvent(() => this.#idleElapsed()),
			Math.min(remaining, MAX_TIMER_DELAY_MS),
		);
		this.#idleTimer.unref?.();
	}

	/** A countdown step woke: keep waiting, or end the call unless the agent works, someone speaks, or the audio moves. */
	#idleElapsed(): void {
		this.#idleTimer = undefined;
		const now = performance.now();
		// A step that woke early, or one of several for a wait past `setTimeout`'s limit.
		if (now < this.#idleDeadline) {
			this.#armIdleTimer(this.#idleDeadline);
			return;
		}
		if (
			this.#pendingDelegations.length > 0 ||
			// `isRunActive` covers a run paused on a background job or subagent, which `isStreaming` does not.
			this.#session.isStreaming ||
			this.#session.isRunActive ||
			this.#outputActivity.active ||
			this.#switchingRoute
		) {
			// The end of that work or speech restarts the countdown; until then, look again a full period later.
			this.#restartIdleTimer();
			return;
		}
		// Words the microphone hears now may not be transcribed yet: look again once they pause. Their
		// transcript restarts the countdown; noise that never becomes one only delays the hang-up.
		if (this.#inputActivity.active) {
			this.#armIdleTimer(now + OUTPUT_RELEASE_MS);
			return;
		}
		this.#endedIdleAfterMinutes = this.#idleMinutes;
		logger.info("Live call idle; ending it", { minutes: this.#idleMinutes });
		void this.stop();
	}

	#refreshAudioPhase(): void {
		if (this.#stopped) return;
		if (this.#muted) {
			this.#emitPhase("muted");
		} else if (this.#switchingRoute) {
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
