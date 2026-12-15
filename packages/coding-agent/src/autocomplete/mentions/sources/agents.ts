/**
 * Peers mention source: the live omp instances of the mesh, one row each
 * ({@link agentMesh}), never their subagents or this session's own — a peer
 * session is what a teammate can be addressed at.
 *
 * 100% synchronous Tier 0. A bare `@` counts live peers of this project only;
 * a typed `@<query>` searches every project's live peers by title, and `@chat:`
 * lists every peer of every project. Peers of another project are tagged with
 * their folder name and rank after this project's at an equal match.
 */
import * as path from "node:path";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { agentMesh } from "../../../irc/mesh";
import type { MeshPeer } from "../../../irc/mesh-protocol";
import type { AgentStatus } from "../../../registry/agent-registry";
import { FuzzyQuery, FuzzyText } from "../../../utils/fuzzy";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionPart,
	type MentionSourceResult,
	rankedSourceResult,
} from "../types";

const MAX_PEER_ITEMS = 25;
const NO_SESSIONS: ReadonlySet<string> = new Set();

/** The part of the mesh link (`AgentMesh`) the peers source reads. */
export interface MentionMesh {
	/** Canonical project directory of this instance. */
	readonly project: string | undefined;
	/** Other instances in this project, or in every project with `allProjects`. */
	peers(options?: { allProjects?: boolean }): readonly MeshPeer[];
}

/** Peer matches, plus which sessions they list so Chat's history can skip them. */
export interface PeerMentionsResult extends MentionSourceResult {
	/** Root session ids (`MeshState.sessionId`) of the peers in `items`. */
	readonly sessionIds: ReadonlySet<string>;
}

export interface PeersMentionHost {
	/** Foreign mesh peers; defaults to `agentMesh()`. */
	readonly mesh?: () => MentionMesh | undefined;
}

function statusTone(status: AgentStatus | "unknown"): TspTone {
	switch (status) {
		case "running":
			return "success";
		case "aborted":
			return "error";
		default:
			return "muted";
	}
}

function statusOrder(status: AgentStatus | "unknown"): number {
	switch (status) {
		case "running":
			return 0;
		case "idle":
			return 1;
		case "parked":
			return 2;
		case "aborted":
			return 3;
		default:
			return 4;
	}
}

function isLiveStatus(status: AgentStatus | "unknown"): boolean {
	return status === "running" || status === "idle";
}

function compactTitle(raw: string | undefined, fallback: string): string {
	const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
	return cleaned || fallback;
}

interface CandidateRow {
	readonly item: MentionItem;
	readonly sessionId: string | undefined;
	/** 0 peer in this project, 1 peer in another project. */
	readonly distance: number;
	readonly statusRank: number;
	readonly score: number;
}

function scoreMatch(
	rawQuery: string,
	fuzzyQuery: FuzzyQuery | undefined,
	primary: string,
	secondary: string,
	allowSecondary: boolean,
): { tier: MatchTier; score: number } | null {
	if (!rawQuery || !fuzzyQuery) return { tier: MATCH_TIER.Medium, score: 0 };
	const q = rawQuery.toLowerCase();
	const p = primary.toLowerCase();
	if (p === q) return { tier: MATCH_TIER.Exact, score: 0 };
	if (p.startsWith(q) || p.includes(`/${q}`) || p.includes(`-${q}`) || p.includes(`_${q}`) || p.includes(` ${q}`)) {
		return { tier: MATCH_TIER.Strong, score: 10 };
	}
	if (p.includes(q)) return { tier: MATCH_TIER.Medium, score: 25 };
	if (allowSecondary) {
		const primaryHit = fuzzyQuery.match(new FuzzyText(primary));
		if (primaryHit.matches) {
			return { tier: primaryHit.score < 30 ? MATCH_TIER.Medium : MATCH_TIER.Weak, score: 30 + primaryHit.score };
		}
		if (secondary) {
			const s = secondary.toLowerCase();
			if (s.includes(q)) return { tier: MATCH_TIER.Weak, score: 80 };
			const secHit = fuzzyQuery.match(new FuzzyText(secondary));
			if (secHit.matches) return { tier: MATCH_TIER.Weak, score: 120 + secHit.score };
		}
	}
	return null;
}

/** `pid <n>`, led by the peer's folder name when `folder` is set (another project). */
function peerPlace(peer: MeshPeer, folder: string | undefined): string {
	return folder ? `${folder} · pid ${peer.pid}` : `pid ${peer.pid}`;
}

function buildPeerItem(peer: MeshPeer, folder: string | undefined, tier: MatchTier): MentionItem {
	const url = `agent://${peer.pid}`;
	const title = compactTitle(peer.title, `pid ${peer.pid}`);
	const tone = statusTone(peer.status);
	const pidFact = peerPlace(peer, folder);
	const detail = peer.status === "unknown" ? pidFact : `${peer.status} · ${pidFact}`;
	return {
		category: "chat",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label: title,
		description: detail,
		nativeDetail: peer.status === "unknown" ? "peer session" : peer.status,
		state: pidFact,
		icon: currentTheme().symbols.symbol("mention.peer"),
		iconName: "users",
		pickerItem: {
			id: `agent:${url}`,
			label: title,
			detail: peer.status === "unknown" ? "peer session" : peer.status,
			dot: tone,
			badges: [{ text: "peer", tone: "accent" }],
			facts: { right: pidFact },
		},
	};
}

/** Live peer matches for Chat, excluding subagents. */
export class PeerMentions implements MentionPart {
	readonly #host: PeersMentionHost;

	constructor(host: PeersMentionHost = {}) {
		this.#host = host;
	}

	querySync(q: MentionQuery): PeerMentionsResult {
		const explicit = q.syntaxLock === "chat";
		const trimmed = q.query.trim();
		const mesh = this.#host.mesh ? this.#host.mesh() : agentMesh();
		const peers = mesh?.peers({ allProjects: explicit || trimmed !== "" }) ?? [];
		const livePeers = explicit ? peers : peers.filter(peer => isLiveStatus(peer.status));

		if (livePeers.length === 0) {
			return {
				category: "chat",
				items: [],
				bestTier: MATCH_TIER.None,
				total: 0,
				available: false,
				sessionIds: NO_SESSIONS,
			};
		}

		const fuzzyQuery = trimmed ? new FuzzyQuery(trimmed) : undefined;
		const rows: CandidateRow[] = [];

		for (const peer of livePeers) {
			const title = compactTitle(peer.title, `pid ${peer.pid}`);
			const folder = peer.project === mesh?.project ? undefined : path.basename(peer.project);
			const where = `peer ${peer.pid}${folder ? ` ${folder}` : ""}`;
			const hit = scoreMatch(trimmed, fuzzyQuery, title, `${where} ${peer.status}`, explicit);
			if (!hit) continue;
			rows.push({
				item: buildPeerItem(peer, folder, hit.tier),
				sessionId: peer.sessionId,
				distance: folder ? 1 : 0,
				statusRank: statusOrder(peer.status),
				score: hit.score,
			});
		}

		rows.sort(
			(a, b) =>
				a.item.tier - b.item.tier || a.distance - b.distance || a.statusRank - b.statusRank || a.score - b.score,
		);

		const result = rankedSourceResult("chat", rows, MAX_PEER_ITEMS, { available: true });
		const sessionIds = new Set<string>();
		for (let i = 0; i < result.items.length; i++) {
			const id = rows[i]!.sessionId;
			if (id) sessionIds.add(id);
		}
		return { ...result, sessionIds };
	}
}
