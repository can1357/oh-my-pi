/**
 * The operator typing to an agent (Agent Hub chat, collab chat, RPC `steer_subagent`): one route for every kind of
 * agent. An agent with a bus receiver (one an extension runs elsewhere) gets the text through it; any other agent is
 * revived if parked and prompted as a steer on its own session.
 */
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { OPERATOR_SENDER_ID } from "../irc/irc-types";

/** Hand `text` to agent `id` as the operator's message; rejects with the reason it was refused. */
export async function sendOperatorMessage<S extends OperatorPromptTarget>(
	id: string,
	text: string,
	options: {
		/** Revives a parked agent and returns its live session. */
		lifecycle: { ensureLive(id: string): Promise<S> };
		bus?: IrcBusApi;
		/** Prompts the live session; defaults to a steer. Lets a caller re-check its own gates first. */
		prompt?: (session: S, text: string) => Promise<unknown>;
	},
): Promise<"receiver" | "session"> {
	const bus = options.bus ?? IrcBus.global();
	if (bus.hasReceiver(id)) {
		await bus.handToReceiver(id, { from: OPERATOR_SENDER_ID, body: text });
		return "receiver";
	}
	const session = await options.lifecycle.ensureLive(id);
	await (options.prompt ?? ((live, body) => live.prompt(body, { streamingBehavior: "steer", origin: "outside" })))(
		session,
		text,
	);
	return "session";
}

/** What the default operator prompt steers. */
export interface OperatorPromptTarget {
	prompt(
		text: string,
		options: {
			streamingBehavior: "steer";
			/** The operator's text enters as the person's input. */
			origin: "outside";
		},
	): Promise<unknown>;
}
