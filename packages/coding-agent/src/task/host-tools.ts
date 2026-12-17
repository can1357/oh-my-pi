import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ToolSession } from "../tools";

/** The session surface that decides which host tools it owns and has active. */
export type HostToolSource = Pick<ToolSession, "getToolByName" | "hasRpcHostTool" | "isToolActive">;

/**
 * `session` as a {@link HostToolSource}, or `undefined` when it cannot lend host tools: an owner
 * stand-in (`--resume`, a cold revive's spec root), or a handle for a session homed elsewhere,
 * carries none of the live registry lookups a forwarding decision needs.
 */
export function hostToolSource(session: unknown): HostToolSource | undefined {
	const candidate = session as Partial<HostToolSource> | null | undefined;
	return typeof candidate?.hasRpcHostTool === "function" &&
		typeof candidate.isToolActive === "function" &&
		typeof candidate.getToolByName === "function"
		? (candidate as HostToolSource)
		: undefined;
}

/**
 * The host tools (`set_host_tools` / `refreshRpcHostTools`) a subagent may call: only the ones its
 * agent definition names in `tools` and the spawning session still has active.
 *
 * A child never inherits host tools implicitly, and the adapter it gets is the parent's own, so a
 * call runs with the parent's authority. Nothing is forwarded from an agent that declares no tool
 * list. Each one comes back as a {@link hostToolView}.
 */
export function listedHostTools(session: HostToolSource, names: readonly string[] | undefined): AgentTool[] {
	if (!names?.length) return [];
	const tools: AgentTool[] = [];
	for (const name of names) {
		if (session.hasRpcHostTool?.(name) !== true) continue;
		if (session.isToolActive?.(name) !== true) continue;
		const tool = session.getToolByName?.(name);
		if (tool) tools.push(hostToolView(tool));
	}
	return tools;
}

/**
 * A plain-object stand-in for a parent adapter. The child registers it like any other tool, and
 * every call still runs the parent's implementation; carrying a view rather than the adapter is
 * what lets a worker-thread subagent receive it (a class instance cannot cross the link).
 */
export function hostToolView(tool: AgentTool): AgentTool {
	return {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		...(tool.strict === undefined ? {} : { strict: tool.strict }),
		...(tool.hidden === undefined ? {} : { hidden: tool.hidden }),
		...(tool.loadMode === undefined ? {} : { loadMode: tool.loadMode }),
		...(tool.deferrable === undefined ? {} : { deferrable: tool.deferrable }),
		...(tool.readsSkillUris === undefined ? {} : { readsSkillUris: tool.readsSkillUris }),
		...(typeof tool.intent === "string" ? { intent: tool.intent } : {}),
		execute(toolCallId, params, signal, onUpdate, context) {
			return tool.execute.call(tool, toolCallId, params, signal, onUpdate, context);
		},
	};
}
