/**
 * The pure codemode catalog: what a script can call, its declarations, its MCP namespace routes,
 * and the prompt section advertising them. No session, worker, or settings imports: callers
 * resolve their own inputs (callables, namespace threshold, connecting servers) and hand them in,
 * so the prompt surface can freeze one snapshot while execution builds another.
 */
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { renderToolSample } from "@earendil-works/pi-codemode/declarations";
import {
	CODEMODE_DESCRIPTION,
	codemodeSection,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	type DiscoveryTool,
} from "@earendil-works/pi-codemode/discovery";
import { planMCPNamespaces } from "../mcp/namespaces";

/** One tool as scripts see it: its declaration and the name scripts call it by. */
export interface CodemodeCallable {
	tool: AgentTool;
	description: string;
}

/** A connecting MCP server whose tools may arrive while a script runs, and the namespace they join. */
export interface CodemodePendingNamespace {
	/** Namespace name the sandbox resolves `<namespace>__<tool>` calls under. */
	readonly name: string;
	/** Raw configured server names sharing this sanitized base, sorted. */
	readonly servers: readonly string[];
}

/** Default output budget when a script sets no `max_output_tokens` (pi-codemode's upstream default). */
export const CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS = 10_000;

/** Everything one catalog build produces: the snapshot a description and an execution both read. */
export interface CodemodeCatalogSnapshot {
	readonly callables: readonly CodemodeCallable[];
	readonly catalog: DiscoveryCatalog;
	readonly section: string | undefined;
	readonly declarations: ReadonlyMap<string, string>;
	/** Sandbox call names (`<namespace>__<method>`) that resolve to the tool's registry name. */
	readonly aliases: ReadonlyMap<string, string>;
	/** Connecting servers advertised as pending namespaces, named as their tools will be. */
	readonly pendingNamespaces: readonly CodemodePendingNamespace[];
}

/**
 * Build one catalog snapshot over `callables` (already filtered to bridge-callable tools, minus
 * `codemode` itself). MCP servers follow the same rule as `eval` globals and `mcp-<server>` bash
 * commands: a server with more tools than `namespaceThreshold` becomes one namespace (with prefix
 * groups above the same threshold); smaller servers stay flat `tools.<mcp__server_tool>` calls.
 * Threshold 0 disables grouping everywhere.
 *
 * `pendingServers` are raw names of connecting MCP servers; they are named in the same pass as
 * the actual servers so a pending name matches the namespace its tools receive on arrival.
 * `taken` is the surface-specific set of already-bound global names (eval's prelude exports;
 * codemode passes an empty set because its names live under `tools`).
 */
export function buildCodemodeCatalog(
	callables: readonly CodemodeCallable[],
	namespaceThreshold = 0,
	pendingServers: readonly string[] = [],
	taken: ReadonlySet<string> = new Set(),
): CodemodeCatalogSnapshot {
	const tools = callables.map(entry => entry.tool);
	const plan = planMCPNamespaces(tools, {
		taken,
		groupAbove: namespaceThreshold,
		// Codemode's threshold 0 disables grouping everywhere, unlike the planner's "select all";
		// names are still assigned (pending servers keep the name their tools will get).
		minServerSize: namespaceThreshold > 0 ? namespaceThreshold : Number.POSITIVE_INFINITY,
		pendingServers,
	});
	const discoveryTools: DiscoveryTool[] = callables.map(({ tool, description }) => ({
		name: tool.name,
		description,
		inputSchema: toolWireSchema(tool) as DiscoveryTool["inputSchema"],
		namespace: plan.namespaceOf.get(tool.name),
	}));
	const discoveryNamespacesByName = new Map<string, DiscoveryNamespace>();
	for (const namespace of plan.namespaces) {
		discoveryNamespacesByName.set(namespace.name, {
			name: namespace.name,
			description: `MCP server ${namespace.servers.join(", ")}`,
			aliases: namespace.servers,
		});
	}
	// Connecting servers are listed as pending so `api("<namespace>")` waits for them and the
	// section marks them connecting; without the entry a lookup never matches a pending name.
	// A pending server whose sanitized base matches an existing actual namespace joins that
	// namespace instead of creating a duplicate catalog entry.
	for (const entry of plan.pending) {
		const existing = discoveryNamespacesByName.get(entry.name);
		if (existing) {
			const aliases = [...new Set([...(existing.aliases ?? []), ...entry.servers])].sort();
			discoveryNamespacesByName.set(entry.name, {
				...existing,
				description: `MCP server ${aliases.join(", ")} (connecting)`,
				aliases,
				pending: true,
			});
			continue;
		}
		discoveryNamespacesByName.set(entry.name, {
			name: entry.name,
			description: `MCP server ${entry.servers.join(", ")} (connecting)`,
			aliases: entry.servers,
			pending: true,
		});
	}
	const discoveryNamespaces = [...discoveryNamespacesByName.values()];
	const catalog: DiscoveryCatalog = { tools: discoveryTools, namespaces: discoveryNamespaces };
	const declarations = new Map(discoveryTools.map(tool => [tool.name, renderToolSample(tool)] as const));
	// ~1200 tokens of declarations in the prompt; the rest stay one-line names plus `api()` on demand.
	const section = codemodeSection(catalog, 1200);
	return {
		callables,
		catalog,
		section,
		declarations,
		aliases: plan.aliases,
		pendingNamespaces: plan.pending,
	};
}

/** Execution policy the description states: the resolved deadline, the cap, and the call budget. */
export interface CodemodeDescriptionPolicy {
	/** Default deadline in seconds for a script with no `timeout_ms`. */
	defaultSec: number;
	/** `tools.maxTimeout` ceiling in seconds; omitted when unset or unlimited. */
	maxTimeout?: number;
	/** Nested call budget; 0 means unlimited. */
	maxToolCalls: number;
}

/**
 * The codemode tool description: pi-codemode's fixed description, the timeout/output/max-call
 * policy, and the catalog section of the snapshot the prompt surface committed. Pure: it never
 * reads a session, so an already-rendered description cannot drift when tools arrive later.
 */
export function codemodeDescription(
	snapshot: CodemodeCatalogSnapshot | undefined,
	policy: CodemodeDescriptionPolicy,
): string {
	const { defaultSec, maxTimeout, maxToolCalls } = policy;
	const ceiling =
		maxTimeout !== undefined && maxTimeout > 0
			? ` Configured tools.maxTimeout: ${maxTimeout}s caps every script.`
			: "";
	const budget = maxToolCalls > 0 ? ` One script may make at most ${maxToolCalls} nested tool calls.` : "";
	const parts = [
		CODEMODE_DESCRIPTION,
		"`api()` is a global helper; do not declare a local variable named `api` (write `const surface = await api()`), because a local `api` shadows the global and fails before initialization.",
		`A script without \`// @options: {"timeout_ms": …}\` stops after ${defaultSec}s; a requested timeout clamps to 1–3600s. Output beyond \`// @options: {"max_output_tokens": N}\` (default ${CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS}; 0 = unlimited) is middle-elided; a persistent session spills the full text to a \`local://\` artifact.${ceiling}${budget}`,
	];
	if (snapshot?.section) parts.push(`## codemode\n\n${snapshot.section}`);
	return parts.join("\n\n");
}
