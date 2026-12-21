/**
 * The dialect of Stencil Cloud's `/v1/realtime` voice calls (Grok Voice), adapted to omp's live events
 * ({@link LiveServerEvent}) and messages ({@link LiveClientMessage}).
 *
 * Unlike GPT-Live, the model is turn-based, has no delegation of its own and answers faster than real time.
 * So the coding agent is a function tool ({@link DELEGATE_TOOL}), whatever the voice has to relay waits for a
 * moment nobody speaks, and an answer's turn ends when the speaker has played it, not when it arrived.
 */
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import delegateToolDescription from "./prompts/voice-delegate-tool.md" with { type: "text" };
import voiceSessionTemplate from "./prompts/voice-session.md" with { type: "text" };
import type { LiveClientMessage, LiveInitialItem, LiveServerEvent } from "./protocol";
import { STENCIL_LIVE_LABEL, stencilLiveErrorMessage } from "./public-protocol";

/** The voice model Stencil Cloud serves on `/v1/realtime`. */
export const STENCIL_VOICE_MODEL = "xai/grok-voice-3.0" as const;

/** Voices of {@link STENCIL_VOICE_MODEL}; the first is omp's default. */
export const GROK_VOICES = [
	"eve",
	"altair",
	"ara",
	"atlas",
	"aurora",
	"carina",
	"castor",
	"celeste",
	"cosmo",
	"helios",
	"helix",
	"iris",
	"kepler",
	"leo",
	"liora",
	"lumen",
	"luna",
	"lux",
	"naksh",
	"orion",
	"perseus",
	"rex",
	"rigel",
	"sal",
	"sirius",
	"ursa",
	"zagan",
	"zenith",
] as const;

/** The function the voice calls to hand a request to the coding agent. */
export const DELEGATE_TOOL = "delegate";

/** The audio of both directions: raw Opus packets, one per event. */
const OPUS_FORMAT = { type: "audio/opus", rate: 24_000 } as const;

/** How long a committed user turn may stay unanswered before omp's own updates stop waiting for the answer. */
const REPLY_WAIT_MS = 3_000;

/** How often a playing answer is checked for its end. */
const PLAYBACK_POLL_MS = 100;

/** Client events omp sends on a voice call. */
export type VoiceClientEvent =
	| { type: "session.update"; session: VoiceSession }
	| { type: "input_audio_buffer.append"; audio: string }
	| {
			type: "conversation.item.create";
			item:
				| { type: "message"; role: "user"; content: [{ type: "input_text"; text: string }] }
				| { type: "function_call_output"; call_id: string; output: string };
	  }
	| { type: "conversation.item.truncate"; item_id: string; content_index: 0; audio_end_ms: number }
	| { type: "response.create" };

/** Session settings of a voice call; the model is in the call's URL. */
export interface VoiceSession {
	instructions: string;
	voice: string;
	turn_detection: { type: "server_vad" };
	audio: { input: { format: typeof OPUS_FORMAT }; output: { format: typeof OPUS_FORMAT } };
	tools: [
		{
			type: "function";
			name: typeof DELEGATE_TOOL;
			description: string;
			parameters: {
				type: "object";
				properties: { request: { type: "string"; description: string } };
				required: ["request"];
			};
		},
	];
	tool_choice: "auto";
}

/** `live.voice` as a Grok voice: its id in any case, else omp's default (the setting may name a GPT-Live voice). */
export function grokVoice(wanted: string | undefined): string {
	const id = wanted?.trim().toLowerCase();
	return GROK_VOICES.find(voice => voice === id) ?? GROK_VOICES[0];
}

/**
 * The call's `session.update`. Earlier conversation rides in the instructions: added as messages, each turn
 * would be billed as a text input.
 */
export function buildVoiceSession(
	instructions: string,
	{ voice, initialItems }: { voice: string; initialItems?: readonly LiveInitialItem[] },
): VoiceClientEvent {
	return {
		type: "session.update",
		session: {
			instructions: prompt.render(voiceSessionTemplate, {
				instructions,
				history: (initialItems ?? []).map(item => ({
					speaker: item.role === "user" ? "User" : "You",
					text: item.content.map(part => part.text).join(" "),
				})),
			}),
			voice,
			turn_detection: { type: "server_vad" },
			audio: { input: { format: OPUS_FORMAT }, output: { format: OPUS_FORMAT } },
			tools: [
				{
					type: "function",
					name: DELEGATE_TOOL,
					description: delegateToolDescription.trim(),
					parameters: {
						type: "object",
						properties: {
							request: { type: "string", description: "The user's request, complete and in their words." },
						},
						required: ["request"],
					},
				},
			],
			tool_choice: "auto",
		},
	};
}

/** Durations (ms) of one Opus frame by configuration, RFC 6716 §3.1. */
function opusFrameMs(config: number): number {
	if (config < 12) return [10, 20, 40, 60][config & 3]!;
	if (config < 16) return [10, 20][config & 1]!;
	return [2.5, 5, 10, 20][config & 3]!;
}

/** The audio an Opus packet holds, in ms (its TOC byte, and the frame count of a code 3 packet); 0 when empty. */
export function opusPacketMs(packet: Uint8Array): number {
	const toc = packet[0];
	if (toc === undefined) return 0;
	const code = toc & 3;
	const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 0x3f : 2;
	return frames * opusFrameMs(toc >> 3);
}

/** What {@link VoiceCallAdapter} drives: the call's socket, its speaker and omp's live events. */
export interface VoiceCallHost {
	send(event: VoiceClientEvent): void;
	/** Queues one Opus packet for the speaker. */
	play(packet: Uint8Array): void;
	/** Silences the speaker and returns the ms of queued audio it never played. */
	clear(): number;
	/** Audio queued and not yet played, in ms. */
	queuedMs(): number;
	emit(event: LiveServerEvent): void;
}

/** One spoken answer: its text and audio so far, kept until the speaker has played it. */
interface Utterance {
	itemId: string;
	text: string;
	ms: number;
	/** All of its audio has arrived. */
	complete: boolean;
}

function parseRecord(payload: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(payload);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** The `request` argument of a {@link DELEGATE_TOOL} call; empty when the model sent none. */
function delegatedRequest(args: unknown): string {
	const parsed = typeof args === "string" ? parseRecord(args) : undefined;
	return typeof parsed?.request === "string" ? parsed.request.trim() : "";
}

/** Turns a voice call's server events into omp's and omp's messages into the call's. */
export class VoiceCallAdapter {
	readonly #host: VoiceCallHost;
	/** Answers not yet played to their end, oldest first. */
	#utterances: Utterance[] = [];
	/** Item the user cut off, whose late audio and text are dropped. */
	#cutItem: string | undefined;
	#playbackTimer: Timer | undefined;
	#userSpeaking = false;
	#responding = false;
	/** A committed user turn the server is about to answer. */
	#replyTimer: Timer | undefined;
	/** Whether the current response spoke, and whether it called a tool. */
	#spoke = false;
	#delegated = false;
	/** Context for the voice to relay once nobody speaks. */
	#updates: string[] = [];
	#lastError: string | undefined;

	constructor(host: VoiceCallHost) {
		this.#host = host;
	}

	/** The server's last error, which explains a socket it closes next. */
	get lastError(): string | undefined {
		return this.#lastError;
	}

	/** Handles one server event. */
	receive(payload: string): void {
		const event = parseRecord(payload);
		if (!event) return;
		switch (event.type) {
			case "session.created":
			case "session.updated": {
				const session = event.session;
				if (!isRecord(session) || typeof session.id !== "string") return;
				const type = event.type === "session.created" ? "session.started" : "session.updated";
				this.#host.emit({ type, session: { id: session.id } });
				return;
			}
			case "input_audio_buffer.speech_started":
				this.#userSpeaking = true;
				this.#interrupt();
				return;
			case "input_audio_buffer.speech_stopped":
				this.#userSpeaking = false;
				this.#awaitReply();
				return;
			case "conversation.item.input_audio_transcription.completed": {
				const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
				if (!transcript) return;
				this.#host.emit({ type: "input_transcript.added", item: { text: transcript } });
				this.#host.emit({ type: "turn.done", turn: { role: "user", transcript } });
				return;
			}
			case "response.created":
				this.#stopAwaitingReply();
				this.#responding = true;
				this.#spoke = false;
				this.#delegated = false;
				return;
			case "response.output_audio.delta": {
				if (typeof event.delta !== "string" || event.item_id === this.#cutItem) return;
				const packet = Buffer.from(event.delta, "base64");
				this.#spoke = true;
				this.#utterance(event.item_id).ms += opusPacketMs(packet);
				this.#host.play(packet);
				return;
			}
			case "response.output_audio_transcript.delta": {
				if (typeof event.delta !== "string" || event.item_id === this.#cutItem) return;
				const utterance = this.#utterance(event.item_id);
				utterance.text += event.delta;
				if (utterance.text.trim()) {
					this.#host.emit({ type: "output_transcript.added", item: { text: utterance.text.trimStart() } });
				}
				return;
			}
			case "response.output_audio_transcript.done":
				if (typeof event.transcript === "string" && event.item_id !== this.#cutItem) {
					this.#utterance(event.item_id).text = event.transcript;
				}
				return;
			case "response.function_call_arguments.done":
				this.#delegate(event);
				return;
			case "response.done":
				this.#finishResponse(event);
				return;
			case "error":
				// Most errors refuse one event and leave the call running; a fatal one is followed by the close.
				this.#lastError = stencilLiveErrorMessage(event.error);
				logger.warn("Live voice call error", { error: this.#lastError });
				return;
			default:
				return;
		}
	}

	/** Sends omp's `message`; a message the dialect has no form for throws. */
	send(message: LiveClientMessage): void {
		switch (message.type) {
			case "delegation.context.append":
			case "session.context.append":
				this.#updates.push(message.content.map(part => part.text).join(""));
				this.#relayUpdates();
				return;
			// The socket's close ends the call.
			case "session.close":
				return;
			default:
				throw new Error(`${STENCIL_LIVE_LABEL} has no equivalent of omp's ${message.type} message`);
		}
	}

	/** Stops the adapter's timers; the call is over. */
	dispose(): void {
		clearTimeout(this.#playbackTimer);
		this.#playbackTimer = undefined;
		this.#stopAwaitingReply();
	}

	/** The utterance of response item `itemId`, started when it is new. */
	#utterance(itemId: unknown): Utterance {
		const id = typeof itemId === "string" ? itemId : "";
		const last = this.#utterances.at(-1);
		if (last?.itemId === id && !last.complete) return last;
		const started: Utterance = { itemId: id, text: "", ms: 0, complete: false };
		this.#utterances.push(started);
		return started;
	}

	/**
	 * The user spoke over the voice: silences the speaker, reports how much of each answer was heard, and cuts the
	 * model's own record of it there, so it does not believe it said what nobody heard.
	 */
	#interrupt(): void {
		let unheard = this.#host.clear();
		const cut: LiveServerEvent[] = [];
		for (const utterance of this.#utterances.toReversed()) {
			const dropped = Math.min(unheard, utterance.ms);
			unheard -= dropped;
			const text = utterance.text.trim();
			if (dropped === 0 && utterance.complete) {
				cut.push({ type: "turn.done", turn: { role: "assistant", transcript: text } });
				continue;
			}
			if (!utterance.complete) this.#cutItem = utterance.itemId;
			const heardMs = utterance.ms - dropped;
			// Speech runs at an even pace, so the share of the audio played is about the share of the text heard.
			const heard = utterance.ms > 0 ? text.slice(0, Math.round((text.length * heardMs) / utterance.ms)) : "";
			cut.push({ type: "turn.interrupted", heard_text: heard, full_text: text });
			if (utterance.itemId) {
				this.#host.send({
					type: "conversation.item.truncate",
					item_id: utterance.itemId,
					content_index: 0,
					audio_end_ms: Math.floor(heardMs),
				});
			}
		}
		this.#utterances = [];
		clearTimeout(this.#playbackTimer);
		this.#playbackTimer = undefined;
		for (const event of cut.toReversed()) this.#host.emit(event);
	}

	/** Ends the turns of the answers the speaker has played, and looks again while one still plays. */
	#watchPlayback(): void {
		clearTimeout(this.#playbackTimer);
		this.#playbackTimer = undefined;
		const queued = this.#host.queuedMs();
		let later = this.#utterances.reduce((sum, utterance) => sum + utterance.ms, 0);
		for (let next = this.#utterances[0]; next?.complete; next = this.#utterances[0]) {
			later -= next.ms;
			if (queued > later) break;
			this.#utterances.shift();
			const transcript = next.text.trim();
			if (transcript) this.#host.emit({ type: "turn.done", turn: { role: "assistant", transcript } });
		}
		if (this.#utterances[0]?.complete) {
			this.#playbackTimer = setTimeout(() => this.#watchPlayback(), PLAYBACK_POLL_MS);
			this.#playbackTimer.unref?.();
		}
	}

	#delegate(event: Record<string, unknown>): void {
		const { name, call_id: id } = event;
		if (typeof id !== "string") return;
		const request = name === DELEGATE_TOOL ? delegatedRequest(event.arguments) : "";
		const output = request
			? "Delivered. The answer arrives later on its own; do not guess it."
			: "Not delivered: call delegate with the user's request as `request`.";
		this.#delegated = true;
		this.#host.send({
			type: "conversation.item.create",
			item: { type: "function_call_output", call_id: id, output },
		});
		if (!request) return;
		this.#host.emit({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text: request }] },
		});
	}

	#finishResponse(event: Record<string, unknown>): void {
		this.#responding = false;
		for (const utterance of this.#utterances) utterance.complete = true;
		const usage = event.usage;
		if (isRecord(usage) && typeof usage.billable_audio_seconds === "number") {
			this.#host.emit({ type: "session.usage.updated", usage: { seconds: usage.billable_audio_seconds } });
		}
		this.#watchPlayback();
		// A response that only called the tool left the user in silence: let the voice say it is on it.
		if (this.#delegated && !this.#spoke && !this.#userSpeaking) {
			this.#respond();
			return;
		}
		this.#relayUpdates();
	}

	/** Hands the waiting updates to the voice, unless someone speaks or is about to be answered. */
	#relayUpdates(): void {
		if (this.#updates.length === 0 || this.#userSpeaking || this.#responding || this.#replyTimer) return;
		// One message for all of them: each is billed.
		const text = this.#updates.join("\n\n");
		this.#updates = [];
		this.#host.send({
			type: "conversation.item.create",
			item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
		});
		this.#respond();
	}

	/** Asks for a response, which counts as running from now on. */
	#respond(): void {
		this.#responding = true;
		this.#spoke = false;
		this.#delegated = false;
		this.#host.send({ type: "response.create" });
	}

	/** The server answers a finished user turn by itself; updates wait for that answer, but not for noise it ignores. */
	#awaitReply(): void {
		clearTimeout(this.#replyTimer);
		this.#replyTimer = setTimeout(() => {
			this.#replyTimer = undefined;
			this.#relayUpdates();
		}, REPLY_WAIT_MS);
		this.#replyTimer.unref?.();
	}

	#stopAwaitingReply(): void {
		clearTimeout(this.#replyTimer);
		this.#replyTimer = undefined;
	}
}
