/**
 * One presentation partition of a session's selected tools: which names present top-level, which
 * mount as tool commands inside `bash`, which are bound to eval namespaces, and which are hidden
 * from direct declarations (still enabled and callable through the bridge). Both the initial
 * construction slate in the SDK and every later apply in `SessionTools` call this, so the two
 * cannot drift.
 */
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { codemodeOnlyHiddenNames } from "../codemode/presentation";
import { isEvalNamespaceTool } from "../mcp/eval-namespaces";
import { namespacedMCPToolNames } from "../mcp/namespaces";
import { isMountableAsToolCommand } from "../tools/tool-commands";

/** The layers a selected tool name can land in. */
export interface ToolPresentationPartition {
	readonly topLevel: readonly string[];
	readonly mounted: ReadonlySet<string>;
	readonly evalBound: ReadonlySet<string>;
	readonly hidden: ReadonlySet<string>;
	readonly transportDemoted: ReadonlySet<string>;
	/** Effective transport after hidden/eval-bound filtering, not merely pre-hidden bash selection. */
	readonly commandTransportActive: boolean;
}

/**
 * Partition `selected` (the enabled capability set) into presentation layers.
 *
 * Special tools (never requested, presented by their own rule) stay outside this function.
 * Hidden tools remain enabled: they are only omitted from the direct declarations the model sees.
 */
export function partitionToolPresentation(
	selected: readonly { readonly name: string; readonly tool: AgentTool }[],
	context: {
		/** `toolCommands` is configured; mount eligibility does not depend on the native host. */
		readonly commandTransportConfigured: boolean;
		/** `toolCommands` exists and a native bash host is available; bash selection is handled inside. */
		readonly commandTransportAvailable: boolean;
		readonly evalSelected: boolean;
		readonly exclusiveEvalNamespaces: boolean;
		readonly mcpNamespaceThreshold: number;
		readonly codemodeOnly: boolean;
		readonly planModeEnabled: boolean;
		readonly isPresentationPinned: (name: string) => boolean;
	},
): ToolPresentationPartition {
	const namespaced = namespacedMCPToolNames(
		selected.map(entry => entry.tool),
		context.mcpNamespaceThreshold,
	);
	const evalBound = new Set(
		context.evalSelected
			? selected
					.filter(
						({ name, tool }) =>
							isEvalNamespaceTool(tool) && (context.exclusiveEvalNamespaces || namespaced.has(name)),
					)
					.map(({ name }) => name)
			: [],
	);
	// `tools.codemode: only` hides the direct declarations of every tool except `codemode` and
	// the loop/user-affordance essentials. Hidden tools stay in the registry and in the eval
	// bridge's enabled set, so scripts still call them; only the wire surface shrinks.
	const hidden = codemodeOnlyHiddenNames(selected, {
		only: context.codemodeOnly,
		planModeEnabled: context.planModeEnabled,
	});
	// Effective transport: the command transport runs inside `bash`, so it is active only while
	// `bash` itself is selected and not hidden. Eval-bound MCP tools do not affect `bash`.
	const commandTransportActive =
		context.commandTransportAvailable && selected.some(({ name }) => name === "bash") && !hidden.has("bash");
	// Mount eligibility excludes hidden, pinned, and exclusive eval-bound tools only: a
	// threshold-namespaced MCP tool still mounts as its server's command and then leaves the
	// top-level list.
	const mountEligible = selected.filter(
		({ name, tool }) =>
			context.commandTransportConfigured &&
			!(context.exclusiveEvalNamespaces && evalBound.has(name)) &&
			!hidden.has(name) &&
			!context.isPresentationPinned(name) &&
			isMountableAsToolCommand(tool),
	);
	const mounted = new Set(commandTransportActive ? mountEligible.map(({ name }) => name) : []);
	const transportDemoted = new Set(
		commandTransportActive ? [] : mountEligible.filter(({ name }) => !evalBound.has(name)).map(({ name }) => name),
	);
	const topLevel = selected
		.map(({ name }) => name)
		.filter(name => !mounted.has(name) && !evalBound.has(name) && !hidden.has(name));
	return { topLevel, mounted, evalBound, hidden, transportDemoted, commandTransportActive };
}
