import { MATCH_TIER, type MentionQuery, type MentionSource, type MentionSourceResult } from "../types";
import { PeerMentions, type PeersMentionHost } from "./agents";
import { HistoryMentions, type SessionsMentionHost } from "./sessions";

/** Supplies the live roster and the current project's conversation history. */
export interface ChatMentionHost extends PeersMentionHost, SessionsMentionHost {
	/** Whether the receiving agent can resolve local chat targets. */
	readonly showLocalChats?: () => boolean;
}

const hiddenChat: MentionSourceResult = {
	category: "chat",
	items: [],
	bestTier: MATCH_TIER.None,
	total: 0,
	available: false,
};

/** Search live peers and past conversations in one scope, with live peers first. */
export class ChatMentionSource implements MentionSource {
	readonly id = "chat" as const;
	readonly label = "Chat";

	readonly #peers: PeerMentions;
	readonly #history: HistoryMentions;
	readonly #showLocalChats: () => boolean;

	constructor(host: ChatMentionHost) {
		this.#peers = new PeerMentions(host);
		this.#history = new HistoryMentions(host);
		this.#showLocalChats = host.showLocalChats ?? (() => true);
	}

	/** Warm history titles without loading transcripts or waiting for the mesh. */
	warm(): Promise<void> {
		return this.#history.warm();
	}

	querySync(query: MentionQuery): MentionSourceResult {
		if (!this.#showLocalChats()) return hiddenChat;
		return this.#withPeers(query, this.#history.querySync(query));
	}

	async queryAsync(query: MentionQuery, signal: AbortSignal): Promise<MentionSourceResult | null> {
		if (!this.#showLocalChats()) return hiddenChat;
		const history = await this.#history.queryAsync(query, signal);
		return this.#showLocalChats() ? history && this.#withPeers(query, history) : hiddenChat;
	}

	#withPeers(query: MentionQuery, history: MentionSourceResult): MentionSourceResult {
		const peers = this.#peers.querySync(query);
		const items =
			peers.items.length === 0
				? history.items
				: history.items.length === 0
					? peers.items
					: [...peers.items, ...history.items];
		return {
			...history,
			items,
			bestTier: peers.bestTier < history.bestTier ? peers.bestTier : history.bestTier,
			total: peers.total + history.total,
			available: peers.available || history.available,
		};
	}
}
