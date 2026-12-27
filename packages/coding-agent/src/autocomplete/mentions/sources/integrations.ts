/**
 * Unified mention source for integrations (`@int:`): MCP resources (`mcp://<resource-uri>`) and
 * the eval preludes a mention switches on (`help://eval/<name>`, see {@link MENTIONABLE_PRELUDES}).
 *
 * Reads the connected servers' cached resource catalogs synchronously; a
 * catalog not loaded yet is fetched in the async pass (never waiting on
 * servers still connecting). URI templates are skipped: they need arguments.
 */
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { MENTIONABLE_PRELUDES, preludeMentionUrl } from "../../../eval/mentionable-preludes";
import { MCPManager, type MCPManagerApi } from "../../../mcp/manager";
import { FuzzyQuery, FuzzyText } from "../../../utils/fuzzy";
import { MENTION_STYLES } from "../style";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceResult,
	rankedSourceResult,
} from "../types";

const MAX_INTEGRATION_ITEMS = 25;

export interface IntegrationsMentionHost {
	/** The MCP manager; defaults to `MCPManager.instance()`. */
	readonly manager?: () => MCPManagerApi | undefined;
}

/** One rankable row: an MCP resource or a mentionable prelude. */
interface IntegrationEntry {
	/** Native picker row id. */
	readonly id: string;
	/** Mention URL written on accept. */
	readonly url: string;
	readonly label: string;
	/** What else a query names it by: the resource URI, the prelude name. */
	readonly key: string;
	/** Text shown beside the label. */
	readonly detail: string;
	readonly description: string;
	/** The MCP server serving the resource. */
	readonly server?: string;
	/** Native icon name. */
	readonly icon: string;
	/** Theme symbol key of its terminal glyph. */
	readonly symbol: string;
}

/** Preludes lead every listing, ahead of MCP resources at equal match strength. */
const PRELUDE_ENTRIES: readonly IntegrationEntry[] = MENTIONABLE_PRELUDES.map(prelude => ({
	id: `prelude:${prelude.name}`,
	url: preludeMentionUrl(prelude),
	label: prelude.label,
	key: prelude.name,
	detail: prelude.description,
	description: prelude.description,
	icon: prelude.icon,
	symbol: prelude.symbol,
}));

function buildIntegrationItem(entry: IntegrationEntry, tier: MatchTier): MentionItem {
	const symbols = currentTheme().symbols;
	return {
		category: "integrations",
		tier,
		value: entry.url,
		insertText: entry.url,
		appendSpace: true,
		label: entry.label,
		description: entry.detail,
		nativeDetail: entry.detail,
		...(entry.server ? { state: entry.server } : {}),
		icon: symbols.symbol(entry.symbol),
		iconName: entry.icon,
		pickerItem: {
			id: entry.id,
			label: entry.label,
			...(entry.detail ? { detail: entry.detail } : {}),
			icon: entry.icon,
			...(entry.server ? { facts: { right: entry.server } } : {}),
		},
	};
}

/** Integrations mention source (`@int:`). */
export class IntegrationsMentionSource implements MentionSource {
	readonly id = "integrations" as const;
	readonly label = "Integrations";

	readonly #host: IntegrationsMentionHost;

	constructor(host: IntegrationsMentionHost = {}) {
		this.#host = host;
	}

	#manager(): MCPManagerApi | undefined {
		return this.#host.manager ? this.#host.manager() : MCPManager.instance();
	}

	/** The preludes, then the resources of every server whose catalog is loaded; `unloaded` names the rest. */
	#entries(manager: MCPManagerApi | undefined): { entries: IntegrationEntry[]; unloaded: string[] } {
		const entries = [...PRELUDE_ENTRIES];
		const unloaded: string[] = [];
		if (!manager) return { entries, unloaded };
		for (const server of manager.getConnectedServers()) {
			const catalog = manager.getServerResources(server);
			if (!catalog) {
				unloaded.push(server);
				continue;
			}
			for (const resource of catalog.resources) {
				const label = (resource.title ?? resource.name ?? resource.uri).trim() || resource.uri;
				const description = (resource.description ?? "").replace(/\s+/g, " ").trim();
				entries.push({
					id: `mcp:${server}:${resource.uri}`,
					url: `mcp://${resource.uri}`,
					label,
					key: resource.uri,
					detail: label === resource.uri ? description : resource.uri,
					description,
					server,
					icon: "link",
					symbol: MENTION_STYLES.integrations.symbol,
				});
			}
		}
		return { entries, unloaded };
	}

	warm(): void {
		const manager = this.#manager();
		if (!manager) return;
		for (const server of this.#entries(manager).unloaded) void manager.ensureServerResources(server).catch(() => {});
	}

	querySync(q: MentionQuery): MentionSourceResult {
		const { entries, unloaded } = this.#entries(this.#manager());
		const explicit = q.syntaxLock === "integrations";
		return this.#rank(q, entries, explicit && unloaded.length > 0, explicit);
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		_onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null> {
		const manager = this.#manager();
		if (!manager || signal.aborted) return null;
		const { unloaded } = this.#entries(manager);
		if (unloaded.length === 0) return null;
		await Promise.allSettled(unloaded.map(server => manager.ensureServerResources(server)));
		if (signal.aborted) return null;
		return this.#rank(q, this.#entries(manager).entries, false, q.syntaxLock === "integrations");
	}

	#rank(
		q: MentionQuery,
		entries: readonly IntegrationEntry[],
		loading: boolean,
		explicit: boolean,
	): MentionSourceResult {
		const trimmed = q.query.trim();
		if (!trimmed) {
			const items = entries
				.slice(0, MAX_INTEGRATION_ITEMS)
				.map(entry => buildIntegrationItem(entry, MATCH_TIER.Medium));
			return {
				category: "integrations",
				items,
				bestTier: MATCH_TIER.Medium,
				total: entries.length,
				loading,
				available: true,
			};
		}
		const lower = trimmed.toLowerCase();
		const fuzzy = new FuzzyQuery(trimmed);
		const scored: Array<{ item: MentionItem; score: number }> = [];
		for (const entry of entries) {
			const label = entry.label.toLowerCase();
			const key = entry.key.toLowerCase();
			let tier: MatchTier | null = null;
			let score = 0;
			if (label === lower || key === lower) tier = MATCH_TIER.Exact;
			else if (label.startsWith(lower) || key.startsWith(lower) || label.includes(` ${lower}`)) {
				tier = MATCH_TIER.Strong;
				score = 10;
			} else if (label.includes(lower) || key.includes(lower) || entry.server?.toLowerCase().includes(lower)) {
				tier = MATCH_TIER.Medium;
				score = 25;
			} else if (explicit) {
				const hit = fuzzy.match(new FuzzyText(`${entry.label} ${entry.key} ${entry.description}`));
				if (hit.matches) {
					tier = MATCH_TIER.Weak;
					score = 60 + hit.score;
				}
			}
			if (tier === null) continue;
			scored.push({ item: buildIntegrationItem(entry, tier), score });
		}
		scored.sort((a, b) => a.item.tier - b.item.tier || a.score - b.score);
		return rankedSourceResult("integrations", scored, MAX_INTEGRATION_ITEMS, { loading, available: true });
	}
}
