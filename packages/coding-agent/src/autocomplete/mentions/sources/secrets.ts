import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { numberedChipLabel } from "../../../atoms/format";
import type { StoredSecretMeta } from "../../../secrets/store";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceResult,
} from "../types";

const MAX_SECRET_ITEMS = 25;
const CACHE_TTL_MS = 60_000;

export interface SecretsMentionHost {
	readonly isEnabled: () => boolean;
	readonly listPersisted: () => Promise<readonly StoredSecretMeta[]>;
	readonly listSessionEphemeral?: () => readonly { id: string; n: number }[];
}

const UNAVAILABLE: MentionSourceResult = {
	category: "secrets",
	items: [],
	bestTier: MATCH_TIER.None,
	total: 0,
	available: false,
};
const EMPTY: MentionSourceResult = { ...UNAVAILABLE, available: true };

function matchSecret(id: string, query: string, explicit: boolean): MatchTier {
	if (!query) return MATCH_TIER.Medium;
	if (id === query) return MATCH_TIER.Exact;
	if (id.startsWith(query)) return MATCH_TIER.Strong;
	if (explicit && id.includes(query)) return MATCH_TIER.Medium;
	return MATCH_TIER.None;
}

/** Complete `@s:` references from IDs alone; secret values never enter this source. */
export class SecretsMentionSource implements MentionSource {
	readonly id = "secrets" as const;
	readonly label = "Secrets";
	readonly #host: SecretsMentionHost;
	#snapshot?: { ids: readonly string[]; expiresAt: number };
	#inflight?: Promise<void>;

	constructor(host: SecretsMentionHost) {
		this.#host = host;
	}

	invalidate(): void {
		this.#snapshot = undefined;
		this.#inflight = undefined;
	}

	warm(): void {
		if (this.#host.isEnabled() && !this.#isFresh()) void this.#refresh();
	}

	#isFresh(): boolean {
		return this.#snapshot !== undefined && Date.now() < this.#snapshot.expiresAt;
	}

	#refresh(): Promise<void> {
		if (this.#inflight) return this.#inflight;
		const pending = Promise.resolve()
			.then(() => this.#host.listPersisted())
			.catch(() => [])
			.then(records => {
				// An invalidated read must not overwrite a newer snapshot.
				if (this.#inflight !== pending) return;
				this.#snapshot = { ids: records.map(record => record.id), expiresAt: Date.now() + CACHE_TTL_MS };
				this.#inflight = undefined;
			});
		this.#inflight = pending;
		return pending;
	}

	querySync(q: MentionQuery): MentionSourceResult {
		if (!this.#host.isEnabled()) return UNAVAILABLE;
		if (q.syntaxLock !== this.id && (q.syntaxLock !== undefined || !q.query)) return EMPTY;
		const loading = !this.#isFresh();
		if (loading) void this.#refresh();
		return this.#rank(q, loading);
	}

	async queryAsync(q: MentionQuery, signal: AbortSignal): Promise<MentionSourceResult | null> {
		if (signal.aborted || (q.syntaxLock !== this.id && (q.syntaxLock !== undefined || !q.query))) return null;
		if (!this.#host.isEnabled()) return UNAVAILABLE;
		if (this.#isFresh()) return this.#rank(q, false);
		await this.#refresh();
		if (signal.aborted) return null;
		return this.#host.isEnabled() ? this.#rank(q, false) : UNAVAILABLE;
	}

	#rank(q: MentionQuery, loading: boolean): MentionSourceResult {
		const explicit = q.syntaxLock === this.id;
		const query = q.query.toLowerCase();
		const ephemeral = explicit ? this.#host.listSessionEphemeral?.() : undefined;
		const matches: { id: string; tier: MatchTier; n?: number }[] = [];
		let ephemeralIds: Set<string> | undefined;
		if (ephemeral?.length) {
			ephemeralIds = new Set();
			for (const { id, n } of ephemeral) {
				ephemeralIds.add(id);
				const tier = matchSecret(id, query, explicit);
				if (tier !== MATCH_TIER.None) matches.push({ id, tier, n });
			}
		}
		for (const id of this.#snapshot?.ids ?? []) {
			if (ephemeralIds?.has(id)) continue;
			const tier = matchSecret(id, query, explicit);
			if (tier !== MATCH_TIER.None) matches.push({ id, tier });
		}
		matches.sort((a, b) => a.tier - b.tier);

		const items: MentionItem[] = [];
		if (matches.length > 0) {
			const symbols = currentTheme().symbols;
			const icon = symbols.symbol("mention.secret");
			const chip = ephemeral?.length ? symbols.symbol("chip.secret") : "";
			for (let i = 0, end = Math.min(matches.length, MAX_SECRET_ITEMS); i < end; i++) {
				const { id, tier, n } = matches[i]!;
				const token = `@s:${id}`;
				const detail = n === undefined ? "saved secret" : `session secret · ${numberedChipLabel(chip, n)}`;
				items.push({
					category: this.id,
					tier,
					value: token,
					insertText: token,
					label: id,
					description: detail,
					nativeDetail: detail,
					icon,
					iconName: "lock",
					secretAtom: { type: "secret", id, ...(n !== undefined ? { ephemeral: true, n } : {}) },
					pickerItem: { id: `secret:${id}`, label: id, detail, icon: "lock", mono: true },
				});
			}
		}
		return { ...EMPTY, items, bestTier: matches[0]?.tier ?? MATCH_TIER.None, total: matches.length, loading };
	}
}
