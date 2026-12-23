import { logger } from "@oh-my-pi/pi-utils";
import { mcpToolNameParts } from "./tool-names";

/** Python keywords: never usable as a method or group name as-is. */
export const PYTHON_KEYWORDS: ReadonlySet<string> = new Set(
	"and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
		" ",
	),
);

/** Generic verbs that never name a prefix group (verb-first servers stay flat). */
const GENERIC_VERBS: ReadonlySet<string> = new Set(
	"get list create update delete remove add set fetch search find read write run check is has can do make new put post patch edit query send start stop open close enable disable describe show upload download retrieve insert upsert count sync apply cancel reset generate validate test execute call invoke lookup watch".split(
		" ",
	),
);

/** Minimum members a prefix needs to become a group. */
const MIN_GROUP_MEMBERS = 3;

/** Minimum kept groups for a tree to be grouped at all. */
const MIN_GROUPS = 2;

/** Minimum fraction of a tree's members the kept groups must cover. */
const MIN_GROUP_COVERAGE = 0.5;

/** MCP route of a registry entry (string `mcpServerName`/`mcpToolName` fields); undefined for non-MCP tools. */
export function mcpToolRoute(tool: object | undefined): { server: string; tool: string } | undefined {
	if (!tool || !("mcpServerName" in tool) || !("mcpToolName" in tool)) return undefined;
	const { mcpServerName, mcpToolName } = tool;
	if (typeof mcpServerName !== "string" || typeof mcpToolName !== "string") return undefined;
	return { server: mcpServerName, tool: mcpToolName };
}

/** One tool of a server tree under its presented member name. */
export interface MCPTreeMember<T> {
	readonly name: string;
	readonly tool: T;
}

/** Prefix group of a server tree; members sorted by name, prefix stripped. */
export interface MCPTreeGroup<T> {
	readonly name: string;
	readonly members: readonly MCPTreeMember<T>[];
}

/** MCP tools of one sanitized server name, optionally split into prefix groups. */
export interface MCPServerTree<T> {
	readonly base: string;
	readonly servers: readonly string[];
	readonly members: readonly MCPTreeMember<T>[];
	readonly groups: readonly MCPTreeGroup<T>[];
	readonly size: number;
}

const byName = (a: { readonly name: string }, b: { readonly name: string }): number =>
	a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function candidatePrefix(name: string, names: ReadonlySet<string>): string | undefined {
	const at = name.indexOf("_");
	if (at <= 0 || at === name.length - 1) return undefined;
	const prefix = name.slice(0, at);
	if (/^[0-9]/.test(prefix) || PYTHON_KEYWORDS.has(prefix) || GENERIC_VERBS.has(prefix) || names.has(prefix)) {
		return undefined;
	}
	return prefix;
}

function groupMembers<T>(members: MCPTreeMember<T>[]): { root: MCPTreeMember<T>[]; groups: MCPTreeGroup<T>[] } {
	const names = new Set(members.map(member => member.name));
	const buckets = new Map<string, MCPTreeMember<T>[]>();
	for (const member of members) {
		const prefix = candidatePrefix(member.name, names);
		if (prefix === undefined) continue;
		const bucket = buckets.get(prefix);
		if (bucket) bucket.push(member);
		else buckets.set(prefix, [member]);
	}
	const kept = [...buckets].filter(([, bucket]) => bucket.length >= MIN_GROUP_MEMBERS);
	const covered = kept.reduce((sum, [, bucket]) => sum + bucket.length, 0);
	if (kept.length < MIN_GROUPS || covered < members.length * MIN_GROUP_COVERAGE) {
		return { root: members, groups: [] };
	}
	const grouped = new Set<MCPTreeMember<T>>();
	const groups = kept.map(([prefix, bucket]) => {
		for (const member of bucket) grouped.add(member);
		return {
			name: prefix,
			members: bucket
				.map(member => ({ name: member.name.slice(prefix.length + 1), tool: member.tool }))
				.sort(byName),
		};
	});
	return { root: members.filter(member => !grouped.has(member)), groups: groups.sort(byName) };
}

/** Trees of the MCP entries of `tools` by sanitized server, sorted by base; non-MCP tools ignored. A member name two tools share keeps the first by registry name (`logger.warn`). Trees with size > groupAbove (groupAbove > 0) get prefix groups per the rule. */
export function buildMCPServerTrees<T extends { readonly name: string }>(
	tools: readonly T[],
	options: { groupAbove: number },
): MCPServerTree<T>[] {
	const byBase = new Map<string, { servers: Set<string>; members: Map<string, T> }>();
	const sorted = [...tools].sort(byName);
	for (const tool of sorted) {
		const route = mcpToolRoute(tool);
		if (!route) continue;
		const parts = mcpToolNameParts(route.server, route.tool);
		let entry = byBase.get(parts.server);
		if (!entry) {
			entry = { servers: new Set(), members: new Map() };
			byBase.set(parts.server, entry);
		}
		entry.servers.add(route.server);
		const existing = entry.members.get(parts.tool);
		if (existing) {
			logger.warn("MCP tools share a namespace member name; keeping the first", {
				member: `${parts.server}.${parts.tool}`,
				kept: existing.name,
				dropped: tool.name,
			});
			continue;
		}
		entry.members.set(parts.tool, tool);
	}
	const trees: MCPServerTree<T>[] = [];
	for (const [base, entry] of byBase) {
		const members = [...entry.members].map(([name, tool]) => ({ name, tool })).sort(byName);
		const split =
			options.groupAbove > 0 && members.length > options.groupAbove
				? groupMembers(members)
				: { root: members, groups: [] };
		trees.push({
			base,
			servers: [...entry.servers].sort(),
			members: split.root,
			groups: split.groups,
			size: members.length,
		});
	}
	return trees.sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
}

/** Registry names (`tool.name`) of MCP entries whose tree has size > threshold; empty when threshold <= 0. */
export function namespacedMCPToolNames(tools: readonly { readonly name: string }[], threshold: number): Set<string> {
	const names = new Set<string>();
	if (threshold <= 0) return names;
	for (const tree of buildMCPServerTrees(tools, { groupAbove: 0 })) {
		if (tree.size <= threshold) continue;
		for (const member of tree.members) names.add(member.tool.name);
	}
	return names;
}

/** `mcp-<base>`: bash command of a namespaced server. */
export function mcpCommandName(base: string): string {
	return `mcp-${base}`;
}
