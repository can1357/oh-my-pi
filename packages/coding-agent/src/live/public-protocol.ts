/**
 * OpenAI's public GPT-Live dialect, as Stencil Cloud's live socket speaks it, adapted to omp's
 * Frameless Bidi events ({@link LiveServerEvent}) and messages ({@link LiveClientMessage}).
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type LiveClientMessage,
	type LiveInitialItem,
	type LiveServerEvent,
	type LiveSessionOptions,
	parseLiveServerEvent,
} from "./protocol";

/** The GPT-Live model Stencil Cloud serves. */
export const STENCIL_LIVE_MODEL = "openai/gpt-live-1.1" as const;

/** Prefix of user-facing errors from Stencil Cloud's live socket. */
export const STENCIL_LIVE_LABEL = "Stencil live";

/**
 * Quiet after the assistant's last transcript fragment that ends its turn. The public dialect marks no
 * turn end, and its fragments arrive paced with the speech, a few hundred milliseconds apart.
 */
export const STENCIL_TURN_QUIET_MS = 2_000;

/** First message on Stencil Cloud's live socket: the session and the WebRTC offer Cloud signals with. */
export type StencilSessionStart = {
	type: "session.start";
	session: {
		model: typeof STENCIL_LIVE_MODEL;
		instructions: string;
		audio?: { output: { voice: string } };
		delegation: { type: "client" };
		input?: LiveInitialItem[];
	};
	transport: { type: "webrtc"; sdp: string };
};

/** Public GPT-Live client events omp sends. */
export type PublicLiveClientMessage =
	| { type: "session.commentary.append"; delegation_id: string | null; content: string }
	| { type: "session.close" };

/** Cloud's answer to `session.start`: the SDP answer, a refusal, or an event that answers neither. */
export type StencilStartReply =
	| { type: "created"; sdp: string }
	| { type: "refused"; message: string }
	| { type: "other" };

type Role = "user" | "assistant";

function parseRecord(payload: unknown): Record<string, unknown> | null {
	if (typeof payload !== "string") return isRecord(payload) ? payload : null;
	try {
		const parsed: unknown = JSON.parse(payload);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** `session.start` for Stencil Cloud: the public session config (`input` for earlier turns) plus the offer. */
export function buildStencilSessionStart(
	instructions: string,
	sdp: string,
	{ voice, initialItems }: LiveSessionOptions = {},
): StencilSessionStart {
	return {
		type: "session.start",
		session: {
			model: STENCIL_LIVE_MODEL,
			instructions,
			...(voice ? { audio: { output: { voice } } } : {}),
			delegation: { type: "client" },
			...(initialItems?.length ? { input: [...initialItems] } : {}),
		},
		transport: { type: "webrtc", sdp },
	};
}

/**
 * A user-facing message for a public `error` event's `error` object: Cloud's code and message, and when a
 * plan limit resets.
 */
export function stencilLiveErrorMessage(error: unknown): string {
	if (!isRecord(error)) return `${STENCIL_LIVE_LABEL}: ${typeof error === "string" ? error : "unknown error"}`;
	const code = typeof error.code === "string" && error.code ? ` (${error.code})` : "";
	const message = typeof error.message === "string" && error.message.trim() ? error.message.trim() : "unknown error";
	const resetsAt = typeof error.resets_at === "string" ? new Date(error.resets_at) : undefined;
	const resets = resetsAt && !Number.isNaN(resetsAt.getTime()) ? ` (resets ${resetsAt.toLocaleString()})` : "";
	return `${STENCIL_LIVE_LABEL}${code}: ${message}${resets}`;
}

/** What Stencil Cloud's refusals of the live socket's upgrade mean, by HTTP status. */
const UPGRADE_REFUSALS: Record<number, string> = {
	401: "the Stencil sign-in was not accepted; sign in again with /login → Stencil",
	402: "live calls need an active omp pass, paid up",
	403: "Stencil Cloud does not serve this account now (waitlisted, frozen billing, or no Cloud access)",
	429: "this workspace runs as many live calls as it may at once; end one and retry",
	503: "Stencil Cloud cannot take live calls right now; retry shortly",
};

/** The user-facing error of an upgrade Stencil Cloud answered with `status` instead of 101. */
export function stencilUpgradeRefusal(status: number): string {
	const meaning = UPGRADE_REFUSALS[status];
	return `${STENCIL_LIVE_LABEL} refused the call (${status})${meaning ? `: ${meaning}` : ""}`;
}

/** Reads Cloud's answer to `session.start` from one socket message. */
export function parseStencilStartReply(payload: unknown): StencilStartReply {
	const event = parseRecord(payload);
	if (event?.type === "error") return { type: "refused", message: stencilLiveErrorMessage(event.error) };
	if (event?.type !== "session.created") return { type: "other" };
	const transport = event.transport;
	const sdp = isRecord(transport) && typeof transport.sdp === "string" ? transport.sdp : "";
	if (!sdp.trim())
		return { type: "refused", message: `${STENCIL_LIVE_LABEL} started a session without an SDP answer` };
	return { type: "created", sdp };
}

/** The public client event carrying `message`; omp messages without one throw. */
export function toPublicLiveMessage(message: LiveClientMessage): PublicLiveClientMessage {
	switch (message.type) {
		// Every append omp makes is meant for the voice to relay, so all of them are commentary.
		case "delegation.context.append":
			return {
				type: "session.commentary.append",
				delegation_id: message.delegation_item_id,
				content: message.content.map(part => part.text).join(""),
			};
		case "session.context.append":
			return {
				type: "session.commentary.append",
				delegation_id: null,
				content: message.content.map(part => part.text).join(""),
			};
		case "session.close":
			return message;
		default:
			throw new Error(`${STENCIL_LIVE_LABEL} has no equivalent of omp's ${message.type} message`);
	}
}

/**
 * Turns the public server events into omp's. Public transcripts are bare fragments without turns, and a
 * delegation carries no task text, so this keeps the open turn of each role: a role's turn ends when the
 * other role speaks, the assistant's also after {@link STENCIL_TURN_QUIET_MS} of quiet (timed by the
 * caller, through {@link PublicLiveAdapter.endAssistantTurn}), the user's before a delegation (whose
 * request is the user's last turn), and both when the session closes.
 */
export class PublicLiveAdapter {
	/** Text of each role's open turn so far. */
	#open: Record<Role, string> = { user: "", assistant: "" };
	/** The user's last finished turn: the request of the next delegation. */
	#lastUserTurn = "";

	/** omp's events for one server event, in order. */
	receive(payload: unknown): LiveServerEvent[] {
		const event = parseRecord(payload);
		if (!event || typeof event.type !== "string") return [];
		switch (event.type) {
			case "session.input_transcript.delta":
				return typeof event.delta === "string" ? this.#fragment("user", event.delta) : [];
			case "session.output_transcript.delta":
				return typeof event.delta === "string" ? this.#fragment("assistant", event.delta) : [];
			case "session.delegation.created":
				return this.#delegation(event.delegation);
			case "session.closed": {
				const closed = parseLiveServerEvent(event);
				const finished = [...this.#finish("user"), ...this.#finish("assistant")];
				return closed ? [...finished, closed] : finished;
			}
			case "session.started":
			case "session.updated":
			case "session.usage.updated": {
				const parsed = parseLiveServerEvent(event);
				return parsed ? [parsed] : [];
			}
			case "error":
				return [{ type: "error", message: stencilLiveErrorMessage(event.error) }];
			default:
				return [{ type: "unknown", wireType: event.type }];
		}
	}

	/** Ends the assistant's open turn once it has been quiet; nothing when no turn is open. */
	endAssistantTurn(): LiveServerEvent[] {
		return this.#finish("assistant");
	}

	/** One role's fragment: the other role's turn ends, and this role's open turn grows. */
	#fragment(role: Role, delta: string): LiveServerEvent[] {
		const events = this.#finish(role === "user" ? "assistant" : "user");
		const text = (this.#open[role] + delta).trimStart();
		this.#open[role] = text;
		if (text) {
			events.push({ type: role === "user" ? "input_transcript.added" : "output_transcript.added", item: { text } });
		}
		return events;
	}

	#finish(role: Role): LiveServerEvent[] {
		const transcript = this.#open[role].trim();
		this.#open[role] = "";
		if (!transcript) return [];
		if (role === "user") this.#lastUserTurn = transcript;
		return [{ type: "turn.done", turn: { role, transcript } }];
	}

	#delegation(delegation: unknown): LiveServerEvent[] {
		if (!isRecord(delegation) || typeof delegation.id !== "string" || delegation.target !== "client") return [];
		const events = this.#finish("user");
		const request = this.#lastUserTurn;
		events.push({
			type: "delegation.created",
			item: {
				type: "delegation",
				target: "client",
				id: delegation.id,
				content: request ? [{ type: "input_text", text: request }] : [],
			},
		});
		return events;
	}
}
