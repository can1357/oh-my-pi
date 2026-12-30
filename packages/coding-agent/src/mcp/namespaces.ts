import type { AgentTool } from "@oh-my-pi/pi-agent-core";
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

/**
 * Lowercase identifiers a namespace global must not take: either language's keywords, runtime
 * globals, Python builtins, the modules and helpers eval preludes bind, and the fixed
 * `help://eval/<topic>` doc topics. Sanitized server names are lowercase, so camelCase globals
 * cannot collide. Reserved even while a prelude is disabled, so a namespace keeps its name
 * across toggles.
 */
export const RESERVED_NAMESPACES: ReadonlySet<string> = new Set([
	...PYTHON_KEYWORDS,
	// JavaScript reserved words.
	..."arguments break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof undefined var void while with yield".split(
		" ",
	),
	// JavaScript runtime and eval realm globals.
	..."atob btoa close console crypto exports fetch fs global location module navigator performance process require self webcrypto".split(
		" ",
	),
	// Python builtins.
	..."abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex copyright credits delattr dict dir divmod enumerate exec exit filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len license list locals map max memoryview min next object oct open ord pow print property quit range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip".split(
		" ",
	),
	// Modules the Python prelude binds as kernel globals.
	..."asyncio collections contextvars inspect json math os re time types typing unquote urllib".split(" "),
	// Eval prelude helpers (both languages) and fixed doc topics.
	..."agent agents budget completion env helpers judge judge_batch log output phase read sh tool wait workpool write".split(
		" ",
	),
	// Built-in eval preludes (SDK `getEvalPreludes`), reserved while disabled too, so a
	// namespace keeps its name across toggles.
	..."archive browser commit computer dsm media ratchet".split(" "),
]);

/** `<namespace>.<name>(args)` runs registry tool `tool`. */
export interface MCPNamespaceMethod {
	readonly name: string;
	readonly tool: AgentTool;
}

/** One namespace over the tools of one sanitized MCP server name. */
export interface MCPNamespace {
	readonly name: string;
	/** Original server names, sorted; several when distinct names sanitize alike. */
	readonly servers: readonly string[];
	/** Root methods, sorted by name. */
	readonly methods: readonly MCPNamespaceMethod[];
	/** Prefix groups (`<namespace>.<group>.<method>`), sorted by name; empty when flat. */
	readonly groups: readonly MCPNamespaceGroup[];
}

/** `<namespace>.<name>`: a prefix group of methods, sorted by name. */
export interface MCPNamespaceGroup {
	readonly name: string;
	readonly methods: readonly MCPNamespaceMethod[];
}

/** A method name valid in both languages: no leading digit, no Python keyword (JS allows keywords as properties). */
export function methodName(tool: string): string {
	const name = /^\d/.test(tool) ? `_${tool}` : tool;
	return PYTHON_KEYWORDS.has(name) ? `${name}_` : name;
}

/** Members as methods named by {@link methodName}, sorted; a name escaping makes collide keeps the first. */
export function escapeMethods(members: readonly MCPTreeMember<AgentTool>[], scope: string): MCPNamespaceMethod[] {
	const methods = new Map<string, AgentTool>();
	for (const member of members) {
		const method = methodName(member.name);
		const existing = methods.get(method);
		if (existing) {
			logger.warn("MCP eval namespace method collision; keeping the first tool", {
				namespace: scope,
				method,
				kept: existing.name,
				ignored: member.tool.name,
			});
			continue;
		}
		methods.set(method, member.tool);
	}
	return [...methods]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([method, tool]) => ({ name: method, tool }));
}

/**
 * Namespace names for every sanitized base. A base that is free (not reserved, not digit-led,
 * not in `taken`) keeps its name; the others gain `mcp_` (digit-led) or `_mcp`, numbered until
 * unique. `taken` is the caller's already-bound global set (eval's enabled prelude exports;
 * codemode passes an empty set — its names live under `tools`, not the global realm). Bases are
 * deduped and sorted before assignment so numbering is deterministic.
 */
export function assignMCPNamespaceNames(
	bases: readonly string[],
	taken: ReadonlySet<string>,
): ReadonlyMap<string, string> {
	const sorted = [...new Set(bases)].sort();
	const free = sorted.filter(base => !/^\d/.test(base) && !RESERVED_NAMESPACES.has(base) && !taken.has(base));
	const assigned = new Set([...free, ...taken]);
	const names = new Map<string, string>();
	for (const base of sorted) {
		let name = base;
		if (!free.includes(base)) {
			const stem = /^\d/.test(base) ? `mcp_${base}` : `${base}_mcp`;
			name = stem;
			for (let suffix = 2; assigned.has(name) || RESERVED_NAMESPACES.has(name); suffix++) name = `${stem}${suffix}`;
			assigned.add(name);
		}
		names.set(base, name);
	}
	return names;
}

/** A connecting server whose tools are not registered yet, named as its base's namespace. */
export interface MCPPendingNamespace {
	readonly name: string;
	/** Raw server names sharing this sanitized base. */
	readonly servers: readonly string[];
}

/** One planned namespace surface: actual namespaces, pending servers, and both routing maps. */
export interface MCPNamespacePlan {
	readonly namespaces: readonly MCPNamespace[];
	readonly pending: readonly MCPPendingNamespace[];
	/** `<namespace>__<method>` or `<namespace>__<group>__<method>` → registry name */
	readonly aliases: ReadonlyMap<string, string>;
	/** registry tool name → final namespace name */
	readonly namespaceOf: ReadonlyMap<string, string>;
}

/**
 * One namespace plan over `tools`' MCP entries: the namespaces (named, methods escaped, prefix
 * groups applied), the connecting servers not yet in the registry, and the two routing maps
 * (`<namespace>__<method>` aliases to registry names, and registry name → namespace).
 *
 * Names are assigned for **all** actual bases plus all pending bases before any
 * `minServerSize` selection, so suffix numbering is stable whether or not a server is grouped;
 * only after assignment are actual namespaces filtered by `minServerSize`
 * (`undefined`/`<= 0` selects all). Pending records are always produced: before connection,
 * discovery must advertise the name the server's tools will get.
 *
 * `taken` is the caller's surface-specific already-bound global set: eval passes its enabled
 * prelude exports, codemode an empty set.
 */
export function planMCPNamespaces(
	tools: readonly AgentTool[],
	options: {
		taken?: ReadonlySet<string>;
		groupAbove: number;
		/** Select actual namespaces only when tree.size > this; undefined/0 selects all. */
		minServerSize?: number;
		/** Raw connecting server names with no already-registered tools. */
		pendingServers?: readonly string[];
	},
): MCPNamespacePlan {
	const taken = options.taken ?? new Set<string>();
	const trees = buildMCPServerTrees(tools, { groupAbove: options.groupAbove });

	// Raw connecting servers with no registered tools, deduped by sanitized base; several raw
	// names sanitizing to one base share one pending record (sorted).
	const pendingByBase = new Map<string, MCPPendingNamespace>();
	for (const server of options.pendingServers ?? []) {
		const base = mcpToolNameParts(server, "pending").server;
		const existing = pendingByBase.get(base);
		if (existing) {
			if (!existing.servers.includes(server)) {
				pendingByBase.set(base, { name: existing.name, servers: [...existing.servers, server].sort() });
			}
			continue;
		}
		pendingByBase.set(base, { name: base, servers: [server] });
	}

	// Assign names for every base at once — actual and pending — before any filtering.
	const names = assignMCPNamespaceNames([...trees.map(tree => tree.base), ...pendingByBase.keys()], taken);

	const minSize = options.minServerSize;
	const selected = new Set(
		minSize === undefined || minSize <= 0
			? trees.map(tree => tree.base)
			: trees.filter(tree => tree.size > minSize).map(tree => tree.base),
	);

	const namespaces: MCPNamespace[] = [];
	const aliases = new Map<string, string>();
	const namespaceOf = new Map<string, string>();
	const callableNames = new Set(tools.map(tool => tool.name));
	for (const tree of trees) {
		const name = names.get(tree.base)!;
		if (!selected.has(tree.base)) continue;
		const namespace: MCPNamespace = {
			name,
			servers: [...tree.servers],
			methods: escapeMethods(tree.members, name),
			groups: tree.groups.map(group => ({
				name: group.name,
				methods: escapeMethods(group.members, `${name}.${group.name}`),
			})),
		};
		namespaces.push(namespace);
		// Aliases target the original registry name; the first tool claiming an alias wins.
		for (const method of namespace.methods) {
			namespaceOf.set(method.tool.name, name);
			const alias = `${name}__${method.name}`;
			if (!callableNames.has(alias)) aliases.set(alias, method.tool.name);
		}
		for (const group of namespace.groups) {
			for (const method of group.methods) {
				namespaceOf.set(method.tool.name, name);
				const alias = `${name}__${group.name}__${method.name}`;
				if (!callableNames.has(alias)) aliases.set(alias, method.tool.name);
			}
		}
	}

	const pending = [...pendingByBase.values()].map(entry => ({ ...entry, name: names.get(entry.name)! }));
	return { namespaces, pending, aliases, namespaceOf };
}
