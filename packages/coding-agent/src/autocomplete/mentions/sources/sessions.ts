/**
 * Unified mention source for past conversations / sessions (`session://<id>`).
 *
 * Warms by scanning indexed candidates' current headers, prompts and status.
 * The first mention query fills in unindexed sessions in the background, then matches from memory.
 */
import * as fs from "node:fs";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	isEmptySession,
	listIndexedSessions,
	listSessionsForPicker,
	sessionDisplayName,
	type SessionInfo,
} from "../../../session/session-listing";
import { sessionDirForCwd } from "../../../session/session-paths";
import { FileSessionStorage } from "../../../session/session-storage";
import { FuzzyQuery, FuzzyText } from "../../../utils/fuzzy";
import { splitCardTitle } from "../../../utils/title-card";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSourceResult,
	rankedSourceResult,
} from "../types";
import { formatShortAge } from "./short-age";

const MAX_SESSION_ITEMS = 25;
const CACHE_TTL_MS = 30_000;
/**
 * Past {@link CACHE_TTL_MS}, a listing whose session directory kept its mtime (no session
 * created, removed or atomically rewritten) stays fresh this long: relisting a bucket of
 * thousands of sessions is what stalls typing. Appends move no directory mtime, so the
 * titles and recency of sessions still being written may lag by this much.
 */
const UNCHANGED_DIR_TTL_MS = 300_000;

export interface SessionsMentionHost {
	readonly getCwd: () => string;
	/** Exclude the active conversation itself from suggestions. */
	readonly getCurrentSessionId?: () => string | undefined;
}

interface SessionSummary {
	readonly id: string;
	readonly title: string;
	readonly firstMessage: string;
	readonly modifiedMs: number;
}

interface SessionSnapshot {
	readonly cwd: string;
	readonly entries: readonly SessionSummary[];
	/** Only a full refresh is fresh; an indexed-candidate warm never suppresses it. */
	readonly loadedAt?: number;
	/** The session directory's mtime when the refresh that built this listing started. */
	readonly dirMtimeMs?: number;
}

/** `dir`'s mtime, or undefined when it cannot be read (no bucket yet). */
function dirMtimeMs(dir: string): number | undefined {
	try {
		return fs.statSync(dir).mtimeMs;
	} catch {
		return undefined;
	}
}

function toSummaries(infos: readonly SessionInfo[]): SessionSummary[] {
	const seen = new Set<string>();
	const out: SessionSummary[] = [];
	for (const info of infos) {
		if (!info.id || seen.has(info.id) || isEmptySession(info)) continue;
		seen.add(info.id);
		const title = sessionDisplayName(info).replace(/\s+/g, " ").trim();
		if (!title) continue;
		out.push({
			id: info.id,
			title,
			firstMessage: (info.firstMessage ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
			modifiedMs: info.modified.getTime(),
		});
	}
	out.sort((a, b) => b.modifiedMs - a.modifiedMs);
	return out;
}

/**
 * The glyph and label a session mention shows for `title`: a card-form title's own
 * icon leads its `CODE: title`, else the `mention.session` glyph leads the title,
 * so a card never sits behind a second icon. Shared by palette rows and draft chips.
 */
export function sessionMentionHead(title: string): { glyph: string; label: string } {
	const card = splitCardTitle(title);
	return card
		? { glyph: card.icon, label: `${card.code}: ${card.title}` }
		: { glyph: currentTheme().symbols.symbol("mention.session"), label: title };
}

function buildSessionItem(entry: SessionSummary, tier: MatchTier): MentionItem {
	const url = `session://${entry.id}`;
	const age = formatShortAge(entry.modifiedMs);
	const shortId = entry.id.slice(0, 8);
	const detail = entry.firstMessage && entry.firstMessage !== entry.title ? entry.firstMessage : shortId;
	const head = sessionMentionHead(entry.title);
	return {
		category: "chat",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label: head.label,
		description: age,
		nativeDetail: detail,
		state: age,
		icon: head.glyph,
		iconName: "message",
		pickerItem: {
			id: `session:${entry.id}`,
			label: head.label,
			detail,
			icon: "message",
			badges: [{ text: "history", tone: "muted" }],
			facts: { right: age },
		},
	};
}

/**
 * Past conversation matches for Chat, ranked by match strength and recency. Queries take
 * `skip`, the session ids Chat already lists as live peers, so a session shows once.
 */
export class HistoryMentions {
	readonly #host: SessionsMentionHost;
	#snapshot: SessionSnapshot | undefined;
	#inflight: { cwd: string; promise: Promise<SessionSnapshot | undefined> } | undefined;

	constructor(host: SessionsMentionHost) {
		this.#host = host;
	}

	/** Scan indexed candidates' headers, prompts and status without scanning unindexed files. */
	async warm(): Promise<void> {
		const cwd = this.#host.getCwd();
		if (this.#snapshot?.cwd === cwd || this.#inflight?.cwd === cwd) return;
		const infos = await listIndexedSessions(sessionDirForCwd(cwd)).catch(() => undefined);
		if (infos && this.#host.getCwd() === cwd && this.#snapshot?.cwd !== cwd && this.#inflight?.cwd !== cwd) {
			this.#snapshot = { cwd, entries: toSummaries(infos) };
		}
	}

	#isFresh(cwd: string): boolean {
		const snap = this.#snapshot;
		if (snap?.cwd !== cwd || snap.loadedAt === undefined) return false;
		const age = Date.now() - snap.loadedAt;
		if (age < CACHE_TTL_MS) return true;
		return (
			age < UNCHANGED_DIR_TTL_MS &&
			snap.dirMtimeMs !== undefined &&
			dirMtimeMs(sessionDirForCwd(cwd)) === snap.dirMtimeMs
		);
	}

	#refresh(cwd: string): Promise<SessionSnapshot | undefined> {
		if (this.#inflight?.cwd === cwd) return this.#inflight.promise;
		const { promise, resolve } = Promise.withResolvers<SessionSnapshot | undefined>();
		this.#inflight = { cwd, promise };
		void (async () => {
			try {
				const dir = sessionDirForCwd(cwd);
				// Read before listing: a session created mid-listing must still count as a change.
				const mtime = dirMtimeMs(dir);
				const listing = await listSessionsForPicker(dir, new FileSessionStorage(), new Set());
				if (listing.sessions.length > 0 && this.#inflight?.promise === promise) {
					this.#snapshot = { cwd, entries: toSummaries(listing.sessions) };
				}
				const full = await listing.complete;
				const snap: SessionSnapshot = {
					cwd,
					entries: toSummaries(full.length > 0 ? full : listing.sessions),
					loadedAt: Date.now(),
					dirMtimeMs: mtime,
				};
				if (this.#inflight?.promise === promise) this.#snapshot = snap;
				resolve(snap);
			} catch {
				resolve(this.#snapshot?.cwd === cwd ? this.#snapshot : undefined);
			} finally {
				if (this.#inflight?.promise === promise) this.#inflight = undefined;
			}
		})();
		return promise;
	}

	#querySnapshot(
		q: MentionQuery,
		snap: SessionSnapshot,
		loading: boolean,
		skip: ReadonlySet<string>,
	): MentionSourceResult {
		const currentId = this.#host.getCurrentSessionId?.();
		const entries =
			currentId || skip.size > 0 ? snap.entries.filter(e => e.id !== currentId && !skip.has(e.id)) : snap.entries;
		const explicit = q.syntaxLock === "chat";
		if (entries.length === 0 && !explicit && !loading) {
			return { category: "chat", items: [], bestTier: MATCH_TIER.None, total: 0, available: false };
		}

		const trimmed = q.query.trim();
		if (!trimmed) {
			const items = entries.slice(0, MAX_SESSION_ITEMS).map(e => buildSessionItem(e, MATCH_TIER.Medium));
			return {
				category: "chat",
				items,
				bestTier: items.length > 0 ? MATCH_TIER.Medium : MATCH_TIER.None,
				total: entries.length,
				loading,
				available: entries.length > 0 || explicit,
			};
		}

		const lower = trimmed.toLowerCase();
		const fuzzyQuery = new FuzzyQuery(trimmed);
		const scored: Array<{ item: MentionItem; score: number; modifiedMs: number }> = [];

		for (const entry of entries) {
			const titleLower = entry.title.toLowerCase();
			const idLower = entry.id.toLowerCase();
			let tier: MatchTier | null = null;
			let score = 0;
			if (titleLower === lower || idLower === lower) {
				tier = MATCH_TIER.Exact;
			} else if (
				titleLower.startsWith(lower) ||
				titleLower.includes(` ${lower}`) ||
				(lower.length >= 4 && idLower.startsWith(lower))
			) {
				tier = MATCH_TIER.Strong;
				score = 10;
			} else if (titleLower.includes(lower)) {
				tier = MATCH_TIER.Medium;
				score = 25;
			} else if (explicit) {
				const hit = fuzzyQuery.match(new FuzzyText(`${entry.title} ${entry.firstMessage}`));
				if (hit.matches) {
					tier = MATCH_TIER.Weak;
					score = 60 + hit.score;
				}
			}
			if (tier === null) continue;
			scored.push({ item: buildSessionItem(entry, tier), score, modifiedMs: entry.modifiedMs });
		}

		scored.sort((a, b) => a.item.tier - b.item.tier || a.score - b.score || b.modifiedMs - a.modifiedMs);
		return rankedSourceResult("chat", scored, MAX_SESSION_ITEMS, {
			loading,
			available: entries.length > 0 || explicit,
		});
	}

	querySync(q: MentionQuery, skip: ReadonlySet<string>): MentionSourceResult {
		const cwd = this.#host.getCwd();
		const explicit = q.syntaxLock === "chat";
		const fresh = this.#isFresh(cwd);
		if (!fresh) void this.#refresh(cwd);
		if (this.#snapshot?.cwd === cwd) {
			return this.#querySnapshot(q, this.#snapshot, !fresh && explicit, skip);
		}
		return {
			category: "chat",
			items: [],
			bestTier: MATCH_TIER.None,
			total: 0,
			loading: explicit,
			available: explicit,
		};
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		skip: ReadonlySet<string>,
	): Promise<MentionSourceResult | null> {
		const cwd = this.#host.getCwd();
		if (signal.aborted) return null;
		const snap = this.#isFresh(cwd) ? this.#snapshot : await this.#refresh(cwd);
		if (signal.aborted || !snap) return null;
		return this.#querySnapshot(q, snap, false, skip);
	}
}
