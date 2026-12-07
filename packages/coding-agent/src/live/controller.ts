import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AudioCapture } from "@oh-my-pi/pi-natives";
import { isRecord, prompt, toError } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "../session/messages";
import { type CapturedCodexTurn, CodexTurnHistory } from "./codex-turn-history";
import agentFinalMessageTemplate from "./prompts/agent-final-message.md" with { type: "text" };
import liveInstructionsTemplate from "./prompts/live-instructions.md" with { type: "text" };
import delegationNotStartedTemplate from "./prompts/delegation-not-started.md" with { type: "text" };
import delegationUnrecoverableTemplate from "./prompts/delegation-unrecoverable.md" with { type: "text" };
import {
	buildDelegationContextAppend,
	buildSessionClose,
	chunkLiveContext,
	type LiveClientMessage,
	type LiveServerEvent,
} from "./protocol";
import { OUTPUT_ACTIVE_LEVEL, OutputActivity } from "./output-activity";
import { type LiveEndpoint, LiveTransport, resolveLiveEndpoint } from "./transport";
import type { LivePhase } from "../modes/view-model/apps/live-visualizer";
import { DEFAULT_LIVE_VOICE } from "./voices";
import { rmsLevel } from "../stt/wav";

const MIN_BARGE_IN_LEVEL = 0.04;
const OUTPUT_ECHO_RATIO = 0.65;
// Codex can delegate just before turn.done. Never stall the call if the final frame is lost.
const TURN_FINAL_WAIT_MS = 1_500;

interface PendingCodexDelegation {
	id: string;
	userBidiTurnId?: string;
	capture?: CapturedCodexTurn;
	timer?: NodeJS.Timeout;
	request?: string;
}

interface CodexAdmission {
	queued: boolean;
	admitted: boolean;
}

function releaseCapture(pending: PendingCodexDelegation): void {
	clearTimeout(pending.timer);
	pending.timer = undefined;
	pending.capture?.release();
	pending.capture = undefined;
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
}

/** Dependencies and presentation callbacks for a live session. */
export interface LiveSessionControllerOptions {
	/** Agent session that performs all delegated coding work. */
	session: AgentSession;
	/** UI callbacks for live session state. */
	callbacks: LiveSessionCallbacks;
	/** Extracts visible assistant text using the caller's normal UI rules. */
	extractAssistantText(message: AssistantMessage): string;
	/** Realtime output voice, defaulting to sol. */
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
	 * phase is `muted`. Levels are not reported in this mode.
	 */
	sdpOffer?: string;
}

function clampLevel(level: number): number {
	if (!Number.isFinite(level) || level <= 0) return 0;
	return Math.min(1, level);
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
	readonly #voice: string;
	readonly #instructionsTemplate: string;
	readonly #sdpOffer: string | undefined;
	/** Optional JSONL diagnostics sink used when `OMP_LIVE_TRACE` names a file. */
	readonly #tracePath: string | undefined;

	#transport: LiveTransport | undefined;
	/** The custom server set by `live.endpoint`, resolved at start; unset uses Codex. */
	#endpoint: LiveEndpoint | undefined;
	readonly #transportAbort = new AbortController();
	readonly #callId = Symbol("live voice call");
	#recorder: AudioCapture | undefined;
	#unsubscribeSession: (() => void) | undefined;
	#sendChain: Promise<void> = Promise.resolve();
	#traceChain: Promise<void> = Promise.resolve();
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
	#activeDelegationId: string | undefined;
	#codex?: {
		turns: CodexTurnHistory;
		seen: Set<string>;
		pending: PendingCodexDelegation[];
		admissions: Map<string, CodexAdmission>;
	};
	#userTranscript = "";
	#assistantTranscript = "";
	#userTranscriptFinal = false;
	#assistantTranscriptFinal = false;
	#userTranscriptTurn = 0;
	#assistantTranscriptTurn = 0;
	#lastTranscript: LiveTranscript | undefined;
	readonly #outputActivity = new OutputActivity(() =>
		this.#guardEvent(() => {
			if (!this.#activeDelegationId) this.#refreshAudioPhase();
		}),
	);

	constructor(options: LiveSessionControllerOptions) {
		this.#session = options.session;
		this.#callbacks = options.callbacks;
		this.#extractAssistantText = options.extractAssistantText;
		this.#voice = options.voice?.trim() || DEFAULT_LIVE_VOICE;
		this.#instructionsTemplate = options.instructions ?? liveInstructionsTemplate;
		this.#sdpOffer = options.sdpOffer;
		this.#tracePath = process.env.OMP_LIVE_TRACE?.trim() || undefined;
	}

	/** Current realtime call phase. */
	get phase(): LivePhase {
		return this.#phase;
	}

	/** Whether microphone input is currently muted. */
	get muted(): boolean {
		return this.#muted;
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
		this.#trace("live.start", { ompSessionId: this.#session.sessionId, voice: this.#voice });
		this.#emitPhase("connecting", true);
		this.#emitTranscript(undefined);
		if (this.#stopped) {
			throw this.#failure ?? new Error("The live session stopped while starting.");
		}

		try {
			this.#endpoint = await resolveLiveEndpoint(this.#session.settings);
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while starting.");
			}
			this.#assertProviderAllowed();
			if (!this.#endpoint) {
				this.#codex = { turns: new CodexTurnHistory(), seen: new Set(), pending: [], admissions: new Map() };
			}
			this.#unsubscribeSession = this.#session.subscribe(event =>
				this.#guardEvent(() => this.#handleSessionEvent(event)),
			);
			const user = currentUser();
			const instructions = prompt.render(this.#instructionsTemplate, user);
			const transport = new LiveTransport({
				authStorage: this.#session.modelRegistry.authStorage,
				endpoint: this.#endpoint,
				sessionId: this.#session.sessionId,
				instructions,
				voice: this.#voice,
				sdpOffer: this.#sdpOffer,
				signal: this.#transportAbort.signal,
				callbacks: {
					onEvent: event => this.#guardEvent(() => this.#handleLiveEvent(event)),
					onOutputLevel: level => this.#guardEvent(() => this.#handleOutputLevel(level)),
				},
			});
			this.#transport = transport;
			await transport.connect();
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while connecting.");
			}
			this.#assertProviderAllowed();
			if (this.#muted) await transport.setMuted(true);
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped before recording began.");
			}
			if (this.#sdpOffer !== undefined) {
				this.#refreshAudioPhase();
				return;
			}
			const recorder = new AudioCapture(16_000, (error, samples) => {
				if (error) {
					this.#reportFailure(error);
					return;
				}
				this.#handleMicrophoneAudio(samples);
			});
			if (this.#stopped) {
				try {
					recorder.stop();
				} catch {
					// Preserve the failure that stopped startup.
				}
				throw this.#failure ?? new Error("The live session stopped while recording began.");
			}
			this.#recorder = recorder;
			this.#refreshAudioPhase();
		} catch (cause) {
			const error = toError(cause);
			this.#reportFailure(error);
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
		const transport = this.#transport;
		if (transport) {
			void transport.setMuted(this.#muted).catch(cause => this.#reportFailure(toError(cause)));
		}
	}

	/** Stops recording, closes the live session, and emits one terminal callback. */
	stop(): Promise<void> {
		if (!this.#stopPromise) this.#stopPromise = this.#stop();
		return this.#stopPromise;
	}

	async #stop(): Promise<void> {
		this.#stopped = true;
		if (this.#codex) {
			for (const pending of this.#codex.pending) releaseCapture(pending);
			this.#codex = undefined;
		}
		this.#trace("live.stop", { ompSessionId: this.#session.sessionId });
		if (this.#session.activeVoiceCall === this.#callId) this.#session.activeVoiceCall = undefined;
		if (
			this.#phase === "connecting" ||
			(cfgOffline.get(this.#session.settings) && this.#session.model?.provider !== "openai-codex")
		) {
			this.#transportAbort.abort();
		}
		this.#outputActivity.dispose();
		this.#unsubscribeSession?.();
		this.#unsubscribeSession = undefined;
		let cleanupError: Error | undefined;

		const recorder = this.#recorder;
		this.#recorder = undefined;
		if (recorder) {
			try {
				recorder.stop();
			} catch (cause) {
				cleanupError = toError(cause);
			}
		}

		await this.#sendChain;
		const transport = this.#transport;
		this.#transport = undefined;
		if (transport) {
			try {
				if (
					!this.#transportAbort.signal.aborted &&
					(!cfgOffline.get(this.#session.settings) || this.#session.model?.provider === "openai-codex")
				) {
					await transport.send(buildSessionClose());
				}
			} catch (cause) {
				cleanupError ??= toError(cause);
			}
			try {
				this.#transportAbort.abort();
				await transport.close();
			} catch (cause) {
				cleanupError ??= toError(cause);
			}
		}

		await this.#traceChain;
		if (cleanupError) this.#emitPhaseSafely("error");
		this.#emitTerminal(cleanupError);
	}

	#guardEvent(handler: () => void): void {
		if (this.#stopped) return;
		try {
			handler();
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	/** Appends one JSONL diagnostic record when `OMP_LIVE_TRACE` names a file; never affects the call. */
	#trace(kind: string, data: object): void {
		const tracePath = this.#tracePath;
		if (!tracePath) return;
		const record = `${JSON.stringify({ ts: new Date().toISOString(), kind, ...data })}\n`;
		this.#traceChain = this.#traceChain
			.then(async () => {
				await fs.mkdir(path.dirname(tracePath), { recursive: true });
				await fs.appendFile(tracePath, record, "utf8");
			})
			.catch(() => {
				// Diagnostics must never break a live call.
			});
	}

	#traceLiveEvent(event: LiveServerEvent): void {
		switch (event.type) {
			case "input_transcript.added":
			case "output_transcript.added":
				this.#trace("live.event", { event: event.type, text: event.item.text });
				break;
			case "turn.done":
				this.#trace("live.event", {
					event: event.type,
					role: event.turn.role,
					transcript: event.turn.transcript,
				});
				break;
			case "delegation.created":
				this.#trace("live.event", {
					event: event.type,
					id: event.item.id,
					userBidiTurnId: event.item.userBidiTurnId,
					content: event.item.content,
				});
				break;
			case "session.started":
			case "session.updated":
				this.#trace("live.event", { event: event.type, sessionId: event.session.id });
				break;
			default:
				this.#trace("live.event", { event: event.type });
				break;
		}
	}

	#handleLiveEvent(event: LiveServerEvent): void {
		this.#traceLiveEvent(event);
		switch (event.type) {
			case "session.started":
				// Mute wins over server-driven phases: a remote peer treats any other phase as unmuted.
				this.#refreshAudioPhase();
				break;
			case "session.updated":
			case "output_audio.delta":
			case "unknown":
				break;
			case "input_transcript.added":
				this.#addTranscript("user", event.item.text);
				break;
			case "output_transcript.added":
				this.#addTranscript("assistant", event.item.text);
				break;
			case "turn.created":
			case "turn.delta":
				this.#codex?.turns.observe(event);
				break;
			case "turn.done":
				if (this.#codex) {
					this.#codex.turns.observe(event);
					for (const pending of this.#codex.pending) {
						if (pending.capture?.final) this.#resolveCodexRequest(pending);
					}
					this.#dispatchNextCodexRequest();
				}
				this.#finishTranscript(event.turn.role, event.turn.transcript);
				break;
			case "delegation.created":
				this.#handleDelegation(event);
				break;
			case "error":
				this.#reportFailure(new Error(event.message));
				break;
		}
	}

	#handleDelegation(event: Extract<LiveServerEvent, { type: "delegation.created" }>): void {
		if (this.#codex) {
			const { id, userBidiTurnId } = event.item;
			if (this.#codex.seen.has(id)) return;
			this.#codex.seen.add(id);
			if (userBidiTurnId === undefined) {
				// Delegation content can be a suffix, and an earlier user turn is not a reliable match.
				this.#queueSend(
					buildDelegationContextAppend(id, prompt.render(delegationUnrecoverableTemplate), "speakable"),
				);
				return;
			}
			const capture = this.#codex.turns.capture(userBidiTurnId);
			const pending: PendingCodexDelegation = { id, userBidiTurnId, capture };
			this.#codex.pending.push(pending);
			if (capture.final) {
				this.#resolveCodexRequest(pending);
				this.#dispatchNextCodexRequest();
			} else {
				pending.timer = setTimeout(() => {
					this.#guardEvent(() => {
						this.#resolveCodexRequest(pending);
						this.#dispatchNextCodexRequest();
					});
				}, TURN_FINAL_WAIT_MS);
			}
			return;
		}
		let request = "";
		for (const content of event.item.content) {
			if (content.type !== "input_text") continue;
			request += `${request ? "\n" : ""}${content.text}`;
		}
		this.#dispatchDelegation(event.item, request);
	}

	#resolveCodexRequest(pending: PendingCodexDelegation): void {
		pending.request = pending.capture?.request();
		releaseCapture(pending);
	}

	#dispatchNextCodexRequest(): void {
		const queue = this.#codex?.pending;
		if (!queue) return;
		while (queue.length) {
			const head = queue[0];
			if (head.capture) return; // Wait for the first handoff, even if a later turn is already final.
			queue.shift();
			if (head.request) {
				this.#dispatchDelegation(head, head.request);
				continue;
			}
			this.#queueSend(
				buildDelegationContextAppend(head.id, prompt.render(delegationUnrecoverableTemplate), "speakable"),
			);
		}
	}

	#dispatchDelegation(item: Pick<PendingCodexDelegation, "id" | "userBidiTurnId">, request: string): void {
		request = request.trim();
		this.#trace("delegation", { id: item.id, userBidiTurnId: item.userBidiTurnId, request });
		if (!request) return;
		this.#session.activeVoiceCall = this.#callId;
		const admission: CodexAdmission | undefined = this.#codex ? { queued: false, admitted: false } : undefined;
		if (admission) this.#codex?.admissions.set(item.id, admission);
		else this.#activeDelegationId = item.id;
		this.#refreshAudioPhase();
		// No end-of-call message follows: the model sees the call's end before the next typed prompt,
		// derived from the transcript at LLM conversion (`convertToLlm`), so it survives a crash or switch.
		void this.#session
			.sendCustomMessage(
				{
					customType: LIVE_DELEGATION_MESSAGE_TYPE,
					content: request,
					display: true,
					attribution: "agent",
					...(this.#codex && { details: { delegationId: item.id } }),
				},
				{
					triggerTurn: true,
					onQueued: admission
						? () => {
								admission.queued = true;
							}
						: undefined,
				},
			)
			.then(started => {
				if (this.#stopped || !admission || started || admission.queued || admission.admitted) return;
				this.#codex?.admissions.delete(item.id);
				this.#queueSend(
					buildDelegationContextAppend(item.id, prompt.render(delegationNotStartedTemplate), "speakable"),
				);
				this.#refreshAudioPhase();
			})
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	/** Offline mode reaches only the session's provider, unless `live.endpoint` names the voice server. */
	#assertProviderAllowed(): void {
		if (this.#endpoint || !cfgOffline.get(this.#session.settings)) return;
		if (this.#session.model?.provider !== "openai-codex") {
			throw new Error("Live audio requires the openai-codex session provider or live.endpoint in offline mode.");
		}
	}

	#handleSessionEvent(event: AgentSessionEvent): void {
		if (event.type === "model_changed") this.#assertProviderAllowed();
		if (
			this.#codex &&
			event.type === "message_start" &&
			event.message.role === "custom" &&
			event.message.customType === LIVE_DELEGATION_MESSAGE_TYPE &&
			isRecord(event.message.details) &&
			typeof event.message.details.delegationId === "string"
		) {
			const id = event.message.details.delegationId;
			const admission = this.#codex.admissions.get(id);
			if (admission) {
				admission.admitted = true;
				this.#codex.admissions.delete(id);
				// Progress/results follow the most recent request actually consumed by the worker.
				this.#activeDelegationId = id;
				this.#refreshAudioPhase();
			}
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			if (event.message.stopReason === "toolUse") this.#appendProgress(event.message);
			return;
		}
		// A run held open by background work (a subagent, an async job) pauses once the model has
		// answered; its `agent_end` may come much later, so the voice takes the answer at the pause.
		if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
			this.#appendFinalResponse(event.messages);
		}
	}

	#appendProgress(message: AssistantMessage): void {
		const delegationId = this.#activeDelegationId;
		if (!delegationId) return;
		const progress = this.#extractAssistantText(message).trim();
		if (!progress) return;
		for (const chunk of chunkLiveContext(progress)) {
			this.#queueSend(buildDelegationContextAppend(delegationId, chunk, "commentary"));
		}
	}

	#appendFinalResponse(messages: readonly AgentMessage[]): void {
		const delegationId = this.#activeDelegationId;
		if (!delegationId) return;
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message?.role !== "assistant") continue;
			const text = this.#extractAssistantText(message).trim();
			if (!text) continue;
			const finalContext = prompt.render(agentFinalMessageTemplate, { message: text });
			for (const chunk of chunkLiveContext(finalContext)) {
				this.#queueSend(buildDelegationContextAppend(delegationId, chunk));
			}
			break;
		}
		this.#activeDelegationId = undefined;
		this.#dispatchNextCodexRequest();
		this.#refreshAudioPhase();
	}

	#handleOutputLevel(level: number): void {
		this.#outputLevel = clampLevel(level);
		this.#outputActivity.observe(this.#outputLevel);
		this.#emitLevels();
		if (!this.#activeDelegationId) this.#refreshAudioPhase();
	}

	#handleMicrophoneAudio(samples: Float32Array): void {
		if (this.#stopped || !this.#transport) return;
		try {
			this.#assertProviderAllowed();
		} catch (cause) {
			this.#reportFailure(toError(cause));
			return;
		}
		if (this.#muted) return;
		this.#inputLevel = rmsLevel(samples);
		this.#emitLevels();
		const outputActive = this.#outputLevel > OUTPUT_ACTIVE_LEVEL;
		const echoThreshold = Math.max(MIN_BARGE_IN_LEVEL, this.#outputLevel * OUTPUT_ECHO_RATIO);
		if (outputActive && this.#inputLevel < echoThreshold) return;
		try {
			this.#transport.pushAudio(samples);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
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
		this.#trace("transcript.state", { role, turn, final, text: normalized });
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

	#queueSend(message: LiveClientMessage): void {
		const transport = this.#transport;
		if (!transport || this.#stopped) return;
		this.#sendChain = this.#sendChain
			.then(async () => {
				if (!this.#stopped) {
					this.#assertProviderAllowed();
					await transport.send(message);
				}
			})
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	#refreshAudioPhase(): void {
		if (this.#stopped) return;
		if (this.#muted) {
			this.#emitPhase("muted");
		} else if (this.#activeDelegationId || this.#codex?.admissions.size) {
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
