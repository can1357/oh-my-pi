import { isRecord } from "@oh-my-pi/pi-utils";

/** Frameless Bidi model used by Codex Desktop live calls. */
export const LIVE_MODEL = "gpt-live-1.1-codex" as const;

/** Maximum UTF-8 payload size accepted by each context append. */
export const CONTEXT_CHUNK_BYTES = 500;

/** Semantic stream selected for appended Frameless Bidi context. */
export type LiveContextChannel = "speakable" | "commentary";

/** Text content item accepted by Frameless Bidi context appends. */
export type LiveInputTextContent = { type: "input_text"; text: string };

/**
 * Earlier conversation seeding a live session (`initial_items`), shaped as Codex sends it: user text is
 * `input_text`, assistant text `output_text`. Codex accepts at most 128 items and ~8192 tokens.
 */
export type LiveInitialItem = {
	type: "message";
	role: "user" | "assistant";
	content: [{ type: "input_text" | "output_text"; text: string }];
};

/** Session settings beyond the instructions; unset fields are left to the server. */
export interface LiveSessionOptions {
	/** Voice id; unset uses the account's selected voice. */
	voice?: string;
	initialItems?: readonly LiveInitialItem[];
}

/** Session object posted alongside the SDP when opening a live call. */
export type LiveSessionPayload = {
	model: typeof LIVE_MODEL;
	instructions: string;
	audio?: { output: { voice: string } };
	delegation: { type: "client" };
	initial_items?: LiveInitialItem[];
};

/**
 * Session configuration a custom live endpoint receives in `session.update` once its sideband
 * opens (signaling sent it only the SDP); the endpoint picks the model.
 */
export type LiveSessionUpdate = {
	type: "realtime";
	instructions: string;
	audio?: { output: { voice: string } };
	delegation: { type: "client" };
	initial_items?: LiveInitialItem[];
};

/** Structured control actions a custom voice server's Thinker can invoke directly on omp. */
export type LiveControlAction =
	| { action: "abort"; reason?: string }
	| { action: "steer"; text: string }
	| { action: "follow_up"; text: string }
	| { action: "status" };

/** Messages sent by the client over the Frameless Bidi data channel. */
export type LiveClientMessage =
	| { type: "session.update"; session: LiveSessionUpdate }
	| {
			type: "delegation.context.append";
			delegation_item_id: string;
			channel?: LiveContextChannel;
			content: LiveInputTextContent[];
	  }
	| {
			type: "session.context.append";
			channel?: LiveContextChannel;
			content: LiveInputTextContent[];
	  }
	| { type: "session.state.update"; state: string }
	| { type: "control.result"; call_id: string; output: string }
	| { type: "response.speak"; text: string; delegation_item_id?: string }
	| { type: "session.close" };

/** Provider-reported cumulative billable duration for one media session. */
export interface LiveUsage {
	seconds: number;
	active_seconds?: number;
	paused_seconds?: number;
}

/** Parsed Frameless Bidi server events, including unsupported wire event types. */
export type LiveServerEvent =
	| { type: "session.usage.updated" | "session.closed"; usage: LiveUsage }
	| {
			type: "session.started" | "session.updated";
			session: { id: string; instructions?: string };
	  }
	| { type: "output_audio.delta"; audio: string }
	| { type: "input_transcript.added" | "output_transcript.added"; item: { text: string } }
	| { type: "turn.created"; turn: { id: string; role: "user" | "assistant"; transcript: string } }
	| { type: "turn.delta"; turnId: string; delta: string }
	| { type: "turn.done"; turn: { id?: string; role: "user" | "assistant"; transcript: string } }
	| {
			type: "delegation.created";
			item: {
				type: "delegation";
				target: "client";
				id: string;
				content: LiveInputTextContent[];
			};
	  }
	| { type: "control.requested"; call_id: string; control: LiveControlAction }
	| { type: "turn.interrupted"; heard_text: string; full_text?: string }
	| { type: "error"; message: string }
	| { type: "unknown"; wireType: string };

type UnknownRecord = Record<string, unknown>;

function parsePayload(payload: unknown): UnknownRecord | null {
	let parsed = payload;
	if (typeof payload === "string") {
		try {
			parsed = JSON.parse(payload);
		} catch {
			return null;
		}
	}
	return isRecord(parsed) ? parsed : null;
}

function parseSessionEvent(
	type: "session.started" | "session.updated",
	payload: UnknownRecord,
): LiveServerEvent | null {
	const session = payload.session;
	if (!isRecord(session) || typeof session.id !== "string") return null;
	if (typeof session.instructions === "string") {
		return { type, session: { id: session.id, instructions: session.instructions } };
	}
	return { type, session: { id: session.id } };
}

function parseTranscriptAddedEvent(
	type: "input_transcript.added" | "output_transcript.added",
	payload: UnknownRecord,
): LiveServerEvent | null {
	const item = payload.item;
	if (!isRecord(item) || typeof item.text !== "string") return null;
	return { type, item: { text: item.text } };
}

function parseTurnDoneEvent(payload: UnknownRecord): LiveServerEvent | null {
	const turn = payload.turn;
	if (!isRecord(turn) || (turn.role !== "user" && turn.role !== "assistant")) return null;
	if (typeof turn.transcript !== "string") return null;
	return {
		type: "turn.done",
		turn: {
			...(typeof turn.id === "string" ? { id: turn.id } : {}),
			role: turn.role,
			transcript: turn.transcript,
		},
	};
}

/** `turn.created` opens a turn with its role and first transcript fragment; `transcript` may be absent or empty. */
function parseTurnCreatedEvent(payload: UnknownRecord): LiveServerEvent | null {
	const turn = payload.turn;
	if (!isRecord(turn) || typeof turn.id !== "string") return null;
	if (turn.role !== "user" && turn.role !== "assistant") return null;
	const transcript = typeof turn.transcript === "string" ? turn.transcript : "";
	return { type: "turn.created", turn: { id: turn.id, role: turn.role, transcript } };
}

/** `turn.delta` carries one transcript fragment and the id of its turn, but not the role. */
function parseTurnDeltaEvent(payload: UnknownRecord): LiveServerEvent | null {
	if (typeof payload.turn_id !== "string" || typeof payload.delta !== "string") return null;
	return { type: "turn.delta", turnId: payload.turn_id, delta: payload.delta };
}

function parseControlRequestedEvent(payload: UnknownRecord): LiveServerEvent | null {
	const callId = payload.call_id;
	const action = payload.action;
	if (typeof callId !== "string" || !callId || typeof action !== "string") return null;
	switch (action) {
		case "abort": {
			const reason = typeof payload.reason === "string" && payload.reason.trim() ? payload.reason.trim() : undefined;
			return {
				type: "control.requested",
				call_id: callId,
				control: { action: "abort", ...(reason ? { reason } : {}) },
			};
		}
		case "steer": {
			if (typeof payload.text !== "string" || !payload.text.trim()) return null;
			return { type: "control.requested", call_id: callId, control: { action: "steer", text: payload.text.trim() } };
		}
		case "follow_up": {
			if (typeof payload.text !== "string" || !payload.text.trim()) return null;
			return {
				type: "control.requested",
				call_id: callId,
				control: { action: "follow_up", text: payload.text.trim() },
			};
		}
		case "status":
			return { type: "control.requested", call_id: callId, control: { action: "status" } };
		default:
			return null;
	}
}

function parseTurnInterruptedEvent(payload: UnknownRecord): LiveServerEvent | null {
	if (typeof payload.heard_text !== "string") return null;
	const fullText = typeof payload.full_text === "string" ? payload.full_text : undefined;
	return {
		type: "turn.interrupted",
		heard_text: payload.heard_text,
		...(fullText !== undefined ? { full_text: fullText } : {}),
	};
}

function parseDelegationCreatedEvent(payload: UnknownRecord): LiveServerEvent | null {
	const item = payload.item;
	if (!isRecord(item) || item.type !== "delegation" || item.target !== "client" || typeof item.id !== "string") {
		return null;
	}
	if (!Array.isArray(item.content)) return null;
	const content: LiveInputTextContent[] = [];
	for (const candidate of item.content) {
		if (!isRecord(candidate) || candidate.type !== "input_text" || typeof candidate.text !== "string") continue;
		content.push({ type: "input_text", text: candidate.text });
	}
	return {
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: item.id, content },
	};
}

function stringifyErrorValue(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value === undefined) return null;
	try {
		return JSON.stringify(value) ?? null;
	} catch {
		return String(value);
	}
}

function parseErrorEvent(payload: UnknownRecord): LiveServerEvent | null {
	if (typeof payload.message === "string") return { type: "error", message: payload.message };
	const error = payload.error;
	if (isRecord(error) && typeof error.message === "string") {
		return { type: "error", message: error.message };
	}
	const message = stringifyErrorValue(error);
	return message === null ? null : { type: "error", message };
}

function isBillableSeconds(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseUsage(value: unknown): LiveUsage | null {
	if (!isRecord(value)) return null;
	const { seconds, active_seconds, paused_seconds } = value;
	if (!isBillableSeconds(seconds)) return null;
	if (active_seconds !== undefined && !isBillableSeconds(active_seconds)) return null;
	if (paused_seconds !== undefined && !isBillableSeconds(paused_seconds)) return null;
	return {
		seconds,
		...(active_seconds !== undefined ? { active_seconds } : {}),
		...(paused_seconds !== undefined ? { paused_seconds } : {}),
	};
}

/** Parse a JSON string or decoded value from the Frameless Bidi data channel. */
export function parseLiveServerEvent(payload: unknown): LiveServerEvent | null {
	const parsed = parsePayload(payload);
	if (!parsed || typeof parsed.type !== "string") return null;

	switch (parsed.type) {
		case "session.started":
		case "session.updated":
			return parseSessionEvent(parsed.type, parsed);
		case "session.usage.updated":
		case "session.closed": {
			const usage = parseUsage(parsed.usage);
			return usage ? { type: parsed.type, usage } : null;
		}
		case "output_audio.delta":
			return typeof parsed.audio === "string" ? { type: parsed.type, audio: parsed.audio } : null;
		case "input_transcript.added":
		case "output_transcript.added":
			return parseTranscriptAddedEvent(parsed.type, parsed);
		case "turn.created":
			return parseTurnCreatedEvent(parsed);
		case "turn.delta":
			return parseTurnDeltaEvent(parsed);
		case "turn.done":
			return parseTurnDoneEvent(parsed);
		case "delegation.created":
			return parseDelegationCreatedEvent(parsed);
		case "control.requested":
			return parseControlRequestedEvent(parsed);
		case "turn.interrupted":
			return parseTurnInterruptedEvent(parsed);
		case "error":
			return parseErrorEvent(parsed);
		default:
			return { type: "unknown", wireType: parsed.type };
	}
}

/** Seed items for earlier conversation turns, oldest first. Codex refuses the call over a lone surrogate. */
export function buildLiveInitialItems(
	turns: readonly { role: "user" | "assistant"; text: string }[],
): LiveInitialItem[] {
	return turns.map(({ role, text }) => ({
		type: "message",
		role,
		content: [{ type: role === "assistant" ? "output_text" : "input_text", text: text.toWellFormed() }],
	}));
}

function sessionSettings({ voice, initialItems }: LiveSessionOptions) {
	return {
		...(voice ? { audio: { output: { voice } } } : {}),
		delegation: { type: "client" } as const,
		...(initialItems?.length ? { initial_items: [...initialItems] } : {}),
	};
}

/** Build the session object posted in the multipart WebRTC call request. */
export function buildLiveSessionPayload(instructions: string, options: LiveSessionOptions = {}): LiveSessionPayload {
	return { model: LIVE_MODEL, instructions, ...sessionSettings(options) };
}

/** Build the `session.update` that configures a custom endpoint's call. */
export function buildLiveSessionUpdate(instructions: string, options: LiveSessionOptions = {}): LiveClientMessage {
	return { type: "session.update", session: { type: "realtime", instructions, ...sessionSettings(options) } };
}

/** Build a context append associated with a server-created delegation. */
export function buildDelegationContextAppend(
	delegationItemId: string,
	text: string,
	channel?: LiveContextChannel,
): LiveClientMessage {
	return {
		type: "delegation.context.append",
		delegation_item_id: delegationItemId,
		...(channel === undefined ? {} : { channel }),
		content: [{ type: "input_text", text }],
	};
}

/** Build context appended to the live session outside a delegation. */
export function buildSessionContextAppend(text: string, channel?: LiveContextChannel): LiveClientMessage {
	return {
		type: "session.context.append",
		...(channel === undefined ? {} : { channel }),
		content: [{ type: "input_text", text }],
	};
}

/** Build a replaceable live-state update for custom endpoints (`session.state.update`). */
export function buildSessionStateUpdate(state: string): LiveClientMessage {
	return { type: "session.state.update", state };
}

/** Build the structured result of a server-requested Thinker control action. */
export function buildControlResult(callId: string, output: string): LiveClientMessage {
	return { type: "control.result", call_id: callId, output };
}

/** Build a direct-to-TTS speech request bypassing Thinker re-generation on custom endpoints. */
export function buildResponseSpeak(text: string, delegationItemId?: string): LiveClientMessage {
	return {
		type: "response.speak",
		text,
		...(delegationItemId ? { delegation_item_id: delegationItemId } : {}),
	};
}

/** Build the message that gracefully closes a live session. */
export function buildSessionClose(): LiveClientMessage {
	return { type: "session.close" };
}

function utf8ByteLength(codePoint: number): number {
	if (codePoint <= 0x7f) return 1;
	if (codePoint <= 0x7ff) return 2;
	if (codePoint <= 0xffff) return 3;
	return 4;
}

/** Split context into character-safe chunks of at most 500 UTF-8 bytes. */
export function chunkLiveContext(text: string): string[] {
	if (text.length === 0) return [""];

	const chunks: string[] = [];
	let chunkStart = 0;
	let chunkBytes = 0;
	let index = 0;
	while (index < text.length) {
		const codePoint = text.codePointAt(index);
		if (codePoint === undefined) break;
		const characterLength = codePoint > 0xffff ? 2 : 1;
		const characterBytes = utf8ByteLength(codePoint);
		if (chunkBytes + characterBytes > CONTEXT_CHUNK_BYTES) {
			chunks.push(text.slice(chunkStart, index));
			chunkStart = index;
			chunkBytes = 0;
		}
		chunkBytes += characterBytes;
		index += characterLength;
	}
	chunks.push(text.slice(chunkStart));
	return chunks;
}
